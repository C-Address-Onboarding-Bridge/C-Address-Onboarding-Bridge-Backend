FROM maven:3.9-eclipse-temurin-21
WORKDIR /app
# Build context is the repository root (see examples/docker-compose.yml) so the
# extracted Java SDK artifact in sdk/java is available (#1220).
COPY examples/java/ /app/
COPY sdk/java/ /tmp/sdk-java/
ENV BRIDGE_BASE_URL=http://mock:3099
RUN mvn -q -B -f /tmp/sdk-java -DskipTests install && mvn -q -DskipTests package
CMD ["mvn", "-q", "exec:java"]
