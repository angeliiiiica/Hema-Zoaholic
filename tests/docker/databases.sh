#!/bin/sh
# Run the gateway and client in the database container's network namespace.
# No port is published and none of the test processes has Internet access.
set -eu
cd "$(dirname "$0")"
image=${1:-zoaholic-blood:test}
db="zh-db-$$"
app="zh-app-$$"
password=$(openssl rand -hex 24)
cleanup() {
    docker stop -t 3 "$app" >/dev/null 2>&1 || :
    docker stop -t 10 "$db" >/dev/null 2>&1 || :
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
docker pull node:22-trixie-slim >/dev/null
start() {
    docker run --rm -d --name "$app" --network "container:$db" \
        --read-only --cap-drop ALL --security-opt no-new-privileges \
        -e "DATABASE_URL=$url" "$image" >/dev/null
}
for driver in postgres mysql; do
    if [ "$driver" = postgres ]; then
        docker run --rm -d --network none --name "$db" -e POSTGRES_USER=gateway \
            -e "POSTGRES_PASSWORD=$password" -e POSTGRES_DB=gateway postgres:17-alpine >/dev/null
        url="postgresql://gateway:$password@127.0.0.1:5432/gateway?sslmode=disable"
        set -- pg_isready -U gateway -h 127.0.0.1
    else
        docker run --rm -d --network none --name "$db" -e MARIADB_RANDOM_ROOT_PASSWORD=1 \
            -e MARIADB_USER=gateway -e "MARIADB_PASSWORD=$password" -e MARIADB_DATABASE=gateway \
            mariadb:11.4 >/dev/null
        url="mysql+asyncmy://gateway:$password@127.0.0.1:3306/gateway?ssl=false"
        set -- healthcheck.sh --connect --innodb_initialized
    fi
    n=0
    until docker exec "$db" "$@" >/dev/null 2>&1; do
        n=$((n + 1))
        if [ "$n" -gt 60 ]; then echo "Database initialization timed out" >&2; exit 1; fi
        sleep 1
    done
    for phase in setup restart; do
        start
        if ! docker run --rm -i --network "container:$db" -e "PHASE=$phase" -e "TEST_SECRET=$password" \
            node:22-trixie-slim node --input-type=module < remote.mjs; then
            docker logs "$app" || :
            exit 1
        fi
        docker stop -t 4 "$app" >/dev/null
        if [ "$phase" = setup ]; then
            # Simulate an old record before the second startup's daily sweep.
            insert="INSERT INTO zh_requests(id,value) VALUES (990,'{\"id\":990,\"timestamp\":1}');"
            if [ "$driver" = postgres ]; then
                docker exec "$db" psql -U gateway -d gateway -v ON_ERROR_STOP=1 -c "$insert" >/dev/null
            else
                docker exec -e "MYSQL_PWD=$password" "$db" mariadb -u gateway -e "$insert" gateway
            fi
        fi
        echo "ok  $driver $phase"
    done
    docker stop -t 10 "$db" >/dev/null
done
