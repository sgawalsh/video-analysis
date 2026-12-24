# Stage 1: Build
FROM golang:1-alpine3@sha256:70bd7ddea8b6cbe5d6943cde279d6b67feb10cc924fb9100d1d8757c1575b280 AS builder
RUN apk add --no-cache git

WORKDIR /src

# Copy go.mod and go.sum for the worker module
COPY src/go.mod src/go.sum ./

# Download dependencies
RUN go mod download

# Copy worker source
COPY src/ .

# Build binary
RUN CGO_ENABLED=0 go build -o worker .

# Stage 2: Minimal image
FROM alpine:3@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e

# Install runtime dependencies
RUN apk upgrade --no-cache && apk add --no-cache \
    python3 \
    py3-pip \
    quickjs \
    && pip install --no-cache-dir --break-system-packages "yt-dlp[default]"

RUN adduser -D worker
COPY --from=builder /src/worker /worker

USER worker
WORKDIR /

CMD ["/worker"]