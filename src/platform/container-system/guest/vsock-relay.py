"""Forward one attached session to its fixed host VSock route until stdin closes."""

import asyncio
import os
import socket
import ssl
import sys


def connect_host(port):
    stream = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
    try:
        stream.settimeout(5)
        stream.connect((socket.VMADDR_CID_HOST, port))
        stream.setblocking(False)
        return stream
    except BaseException:
        stream.close()
        raise


async def copy(source, destination):
    while chunk := await source.read(65536):
        destination.write(chunk)
        await destination.drain()


async def open_host(port, tls):
    stream = await asyncio.to_thread(connect_host, port)
    try:
        return await asyncio.open_connection(
            sock=stream, ssl=tls, server_hostname="localhost" if tls else None
        )
    except BaseException:
        stream.close()
        raise


async def forward(reader, writer, port, tls, token):
    remote = None
    tasks = []
    try:
        incoming, remote = await open_host(port, tls)
        if token:
            remote.write(
                (
                    "GET /ide HTTP/1.1\r\nHost: localhost\r\n"
                    "Connection: Upgrade\r\nUpgrade: sandbox-stream\r\n"
                    f"Authorization: Bearer {token}\r\n\r\n"
                ).encode("ascii")
            )
            await remote.drain()
            response = await asyncio.wait_for(incoming.readuntil(b"\r\n\r\n"), 5)
            if not response.startswith(b"HTTP/1.1 101 "):
                return
        tasks = [
            asyncio.create_task(copy(reader, remote)),
            asyncio.create_task(copy(incoming, writer)),
        ]
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    except (OSError, EOFError, asyncio.LimitOverrunError):
        pass
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if remote:
            remote.close()
        writer.close()


async def main(port):
    loop = asyncio.get_running_loop()
    closed = asyncio.Event()
    loop.add_reader(0, closed.set)
    token = os.environ.get("SANDBOX_IDE_TOKEN")
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    tls.load_verify_locations(cadata=os.environ["SANDBOX_HOST_BRIDGE_CERTIFICATE"])
    # Do not advertise guest ports until the host proves its session identity.
    _, probe = await asyncio.wait_for(open_host(port, tls), 5)
    probe.close()
    clients = set()

    async def accept(reader, writer, ide=False):
        if len(clients) >= 32:
            writer.close()
            return
        clients.add(writer)
        try:
            await forward(
                reader, writer, port, tls if ide else None, token if ide else None
            )
        finally:
            clients.remove(writer)

    async with await asyncio.start_server(accept, "127.0.0.1", 0) as bridge:
        local = bridge.sockets[0].getsockname()[1]
        if token:
            async with await asyncio.start_server(
                lambda r, w: accept(r, w, True), "127.0.0.1", 0
            ) as ide:
                print(local, ide.sockets[0].getsockname()[1])
                await closed.wait()
        else:
            print(local, 0)
            await closed.wait()


if __name__ == "__main__":
    asyncio.run(main(int(sys.argv[1])))
