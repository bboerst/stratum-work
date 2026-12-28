# Mempool recorder (stratum-work#180): a static binary on scratch, running as an unprivileged user.
FROM golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /mempool-recorder . && /mempool-recorder -h 2>&1 | head -1

FROM scratch
# CA bundle for an https RPC endpoint without a CA file.
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build /mempool-recorder /mempool-recorder
USER 65534:65534
ENTRYPOINT ["/mempool-recorder"]
