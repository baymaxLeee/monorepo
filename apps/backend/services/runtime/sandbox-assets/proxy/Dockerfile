FROM debian:bookworm-slim
ARG DEBIAN_MIRROR=deb.debian.org
RUN sed -i "s|deb.debian.org|${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
    && apt-get update && apt-get install -y --no-install-recommends squid socat tini ca-certificates python3 \
    && rm -rf /var/lib/apt/lists/*
COPY apps/backend/services/runtime/sandbox-assets/proxy/squid.conf /etc/squid/squid.conf
COPY apps/backend/services/runtime/sandbox-assets/proxy/endpoint_auth.py /usr/local/bin/endpoint-auth
COPY apps/backend/services/runtime/sandbox-assets/proxy/start.sh /usr/local/bin/start-proxy
RUN chmod 0555 /usr/local/bin/start-proxy /usr/local/bin/endpoint-auth
COPY apps/backend/services/runtime/sandbox-assets/proxy/ERR_ACCESS_DENIED /usr/share/squid/errors/en/ERR_ACCESS_DENIED
EXPOSE 3128
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/start-proxy"]
