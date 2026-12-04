---
type: knowledge
status: active
summary: Docker lessons: build cache, image size, volumes, networking and containers that exit.
aliases: [containers, docker compose]
tags: [knowledge, docker]
created: 2026-10-01
updated: 2026-11-15
---
# Docker

## Gotchas
- 2026-10-07: every build reinstalls all dependencies: copying the whole source before installing invalidates the layer cache. Copy the lock file first, install, then copy the rest.
- 2026-10-13: a container cannot reach a service on the host at `localhost`, which is the container itself. Use `host.docker.internal`.
- 2026-10-18: files written by a container into a bind mount are owned by root on Linux hosts. Run the container with `--user $(id -u):$(id -g)`.
- 2026-11-15: the container exits right after starting because its main process runs in the background. Run the server in the foreground as PID 1.

## How-to
- 2026-10-27: shrink an image with a multi-stage build: compile in a full image, copy only the output into a slim runtime image.
