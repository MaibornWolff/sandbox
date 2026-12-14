# Install a standalone release

Standalone Sandbox needs a [workspace runtime](RUNTIMES.md), but not Node.js or Bun to run.
For Microsandbox, [install the host provider](MICROSANDBOX.md#install-the-host-provider) separately.
On macOS or Linux with glibc, you can also [install with Homebrew](../README.md#2-install-and-configure-sandbox).

1. Download `SHA256SUMS` and the archive for your system from the latest [release](https://github.com/MaibornWolff/sandbox/releases/latest):
   - macOS: `darwin-arm64.zip` for Apple silicon or `darwin-x64.zip` for Intel.
   - Linux with glibc: `linux-arm64.tar.gz` or `linux-x64.tar.gz`.
   - Windows: `windows-x64.zip`. Extract it on Windows, not in WSL.
2. Replace `ARCHIVE` with your filename, then compare the result with `SHA256SUMS`:
   - macOS: `shasum -a 256 ARCHIVE`
   - Linux: `sha256sum ARCHIVE`
   - Windows PowerShell: `Get-FileHash -Algorithm SHA256 .\ARCHIVE`
3. If the checksum matches, extract the archive and keep its files together.
4. Run `./bin/sandbox init` from the extracted directory, or `.\bin\sandbox.exe init` in Windows PowerShell.

See [updates](UPDATES.md#update-the-cli) to upgrade the CLI.
