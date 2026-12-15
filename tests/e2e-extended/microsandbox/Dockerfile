FROM sandbox-user:latest
RUN apt-get update && apt-get install -y --no-install-recommends busybox-static && rm -rf /var/lib/apt/lists/*
RUN gosu sandbox npm install --global @earendil-works/pi-coding-agent@1.10.0
RUN cat /proc/sys/kernel/random/uuid > /etc/pilot-image-id
