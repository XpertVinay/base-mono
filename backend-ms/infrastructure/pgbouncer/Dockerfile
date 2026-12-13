FROM alpine:3.20

RUN apk add --no-cache pgbouncer postgresql16-client \
    && mkdir -p /etc/pgbouncer /var/run/pgbouncer \
    && chown -R nobody:nobody /etc/pgbouncer /var/run/pgbouncer

COPY pgbouncer.ini /etc/pgbouncer/pgbouncer.ini.template
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

USER nobody
EXPOSE 6432

HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=5 \
  CMD nc -z 127.0.0.1 6432 || exit 1

ENTRYPOINT ["/entrypoint.sh"]
