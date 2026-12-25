FROM maven:3.9-eclipse-temurin-26 AS build
WORKDIR /src
# The Maven reactor needs all module descriptors even for a partial build.
RUN --mount=from=java_src,target=/code \
    --mount=type=cache,target=/root/.m2/repository \
    cd /code \
    && cp -R --parents pom.xml application/pom.xml offline-processing/pom.xml \
        config-compiler/pom.xml config-compiler/*/pom.xml services/common/pom.xml \
        services/movielens/pom.xml proto/pom.xml core/pom.xml services/clips/pom.xml \
        proto/src core/src config-compiler/config-compiler-runtime/src adapters/studio/pom.xml adapters/studio/src services/clips/src /src \
    && cd /src \
    && mvn -B -ntp -pl services/clips -am package -DskipTests

FROM eclipse-temurin:26-jre
WORKDIR /app
COPY --from=build --chown=1001:1001 /src/services/clips/target/clip-ranking.jar ./
COPY --from=build --chown=1001:1001 /src/services/clips/target/lib ./lib/
USER 1001:1001
HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=4 \
    CMD ["bash", "-ec", "exec 3<>/dev/tcp/127.0.0.1/8791; printf 'GET /health HTTP/1.0\\r\\nHost: localhost\\r\\n\\r\\n' >&3; read -r status <&3; [[ $status == *' 200 '* ]]"]
ENTRYPOINT ["java", "--add-modules", "jdk.incubator.vector", "--enable-native-access=ALL-UNNAMED", "-jar", "clip-ranking.jar"]
