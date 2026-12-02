# Go collector (stratum-work#148): a static binary on scratch, running as an unprivileged user.
FROM golang:1.27.4-alpine@sha256:70bd7ddea8b6cbe5d6943cde279d6b67feb10cc924fb9100d1d8757c1575b280 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /collector . && /collector -h 2>&1 | head -1

FROM scratch
# CA bundle for TLS to Postgres (sslmode verify-ca / verify-full against a public CA).
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build /collector /collector
USER 65534:65534
ENTRYPOINT ["/collector"]
