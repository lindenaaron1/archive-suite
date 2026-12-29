# The Android SDK and nothing else. `node android/build.mjs` makes this image and builds the app in it.
FROM eclipse-temurin:21-jdk-noble@sha256:94b1944cddd1829ecf6adec6f7b0dd9eb8727320d91309cf053ee9429baf5630
ENV ANDROID_HOME=/sdk ANDROID_SDK_ROOT=/sdk GRADLE_USER_HOME=/cache/gradle
RUN apt-get update && apt-get install -y --no-install-recommends unzip curl && rm -rf /var/lib/apt/lists/*
RUN curl -fsSLo /tmp/tools.zip https://dl.google.com/android/repository/commandlinetools-linux-17093898_latest.zip \
  && echo "004febf4fc1c08a429c3a8bb9811ce5b48c69652  /tmp/tools.zip" | sha1sum -c - \
  && mkdir -p /sdk/cmdline-tools && unzip -q /tmp/tools.zip -d /sdk/cmdline-tools && mv /sdk/cmdline-tools/cmdline-tools /sdk/cmdline-tools/latest && rm /tmp/tools.zip
RUN yes | /sdk/cmdline-tools/latest/bin/sdkmanager --licenses >/dev/null \
  && /sdk/cmdline-tools/latest/bin/sdkmanager "platforms;android-37.0" "build-tools;37.0.0" "platform-tools" >/dev/null
ENV PATH="${PATH}:/sdk/platform-tools:/sdk/build-tools/37.0.0"
WORKDIR /work
