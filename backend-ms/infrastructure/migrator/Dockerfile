# Must be built with repository backend-ms root context:
#   docker build -f infrastructure/migrator/Dockerfile -t ghcr.io/enterprise-ms/db-migrator:latest .
FROM postgres:16-alpine

COPY infrastructure/migrator/migrate.sh /migrate.sh
COPY init-db.sql /migrations-root/init-db.sql
COPY services /migrations-services

RUN chmod +x /migrate.sh

USER 1000
ENTRYPOINT ["sh", "/migrate.sh"]
