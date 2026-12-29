plugins {
    id("com.android.application")
}

// The signing key comes only from the environment. Without it the release build is unsigned, so that anybody can build it.
val keystore: String? = System.getenv("ANDROID_KEYSTORE")?.takeIf { it.isNotBlank() }

android {
    namespace = "io.github.lindenaaron1.archivesuite"
    compileSdk = 37
    buildToolsVersion = "37.0.0"

    defaultConfig {
        applicationId = "io.github.lindenaaron1.archivesuite"
        minSdk = 26
        // 36 on purpose: Android 17 hides every text with a one-time code for three hours from apps that target 37.
        targetSdk = 36
        // Goes up with every release: Android then never puts an older file over a newer one.
        versionCode = 10001
        versionName = "1.0.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    signingConfigs {
        if (keystore != null) {
            create("release") {
                storeFile = file(keystore)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS") ?: "archive-suite"
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD") ?: System.getenv("ANDROID_KEYSTORE_PASSWORD")
            }
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = if (keystore != null) signingConfigs.getByName("release") else null
        }
    }
    buildFeatures {
        buildConfig = true
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    // The list of libraries that Google Play wants inside the file. Nobody else can read it, so it stays out.
    dependenciesInfo {
        includeInApk = false
        includeInBundle = false
    }
    testOptions {
        unitTests {
            isIncludeAndroidResources = true
            all {
                it.maxHeapSize = "2g"
                it.systemProperty("robolectric.offline", "false")
            }
        }
    }
    lint {
        abortOnError = true
        warningsAsErrors = false
        checkDependencies = false
    }
}

dependencies {
    implementation("androidx.work:work-runtime:2.12.0")
    // Both come with the library above in just these versions. They are named because the app asks them about unused apps.
    implementation("androidx.core:core:1.12.0")
    implementation("androidx.concurrent:concurrent-futures:1.1.0")
    implementation("com.google.zxing:core:3.6.0")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.robolectric:robolectric:4.18.1")
    testImplementation("androidx.test:core:1.7.0")
    testImplementation("androidx.work:work-testing:2.12.0")

    androidTestImplementation("androidx.test:runner:1.7.0")
    androidTestImplementation("androidx.test.ext:junit:1.3.0")
    androidTestImplementation("androidx.test.uiautomator:uiautomator:2.4.1")
}

/** Writes the libraries inside the app with their versions, for THIRD_PARTY_NOTICES.md. */
tasks.register("libraries") {
    val found = configurations.named("releaseRuntimeClasspath").map { c -> c.incoming.resolutionResult.allComponents.mapNotNull { it.moduleVersion }.filter { it.group != "archive-suite" }.map { "${it.group}:${it.name}:${it.version}" }.sorted() }
    doLast { found.get().forEach { println("library $it") } }
}
