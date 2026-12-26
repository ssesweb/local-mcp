plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val includeEmulatorAbi = (project.findProperty("lmcpIncludeEmulatorAbi")?.toString() ?: "false")
    .trim()
    .equals("true", ignoreCase = true)

val allowDebugReleaseSigning = (project.findProperty("lmcpAllowDebugReleaseSigning")?.toString() ?: "false")
    .trim()
    .equals("true", ignoreCase = true)

android {
    namespace = "net.localmcp.mobile"
    compileSdk = 35

    defaultConfig {
        applicationId = "net.localmcp.mobile"
        minSdk = 26
        targetSdk = 35
        versionCode = System.getenv("ANDROID_VERSION_CODE")?.toIntOrNull() ?: 605036
        versionName = System.getenv("ANDROID_VERSION_NAME")?.takeIf { it.isNotBlank() } ?: "0.3.1-preview"
        val updateChannel = (System.getenv("ANDROID_UPDATE_CHANNEL") ?: "preview")
            .trim()
            .lowercase()
            .let { if (it == "stable") "stable" else "preview" }
        resValue("string", "app_update_channel", updateChannel)
        resourceConfigurations += listOf("en", "zh", "b+zh+Hant", "ja", "es", "ko", "fr", "de", "pt")
        ndk {
            abiFilters += listOf("arm64-v8a")
            if (includeEmulatorAbi) {
                abiFilters += "x86_64"
            }
        }
    }

    signingConfigs {
        create("release") {
            val keystorePath = System.getenv("ANDROID_KEYSTORE_PATH")
            if (!keystorePath.isNullOrBlank()) {
                storeFile = file(keystorePath)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD") ?: ""
                keyAlias = System.getenv("ANDROID_KEY_ALIAS") ?: "localmcp"
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD") ?: ""
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            val releaseSigning = signingConfigs.getByName("release")
            if (releaseSigning.storeFile != null) {
                signingConfig = releaseSigning
            } else if (allowDebugReleaseSigning) {
                signingConfig = signingConfigs.getByName("debug")
            }
        }
        debug {
            isMinifyEnabled = false
            applicationIdSuffix = ".debug"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    packaging {
        jniLibs {
            // Extract bundled Go sidecars to nativeLibraryDir with execute bit (Android 10+ W^X compliant).
            useLegacyPackaging = true
        }
        resources {
            excludes += setOf(
                "META-INF/*.kotlin_module",
                "META-INF/AL2.0",
                "META-INF/LGPL2.1",
                "META-INF/DEPENDENCIES",
                "DebugProbesKt.bin"
            )
        }
    }
}

val verifyReleaseSigningConfig = tasks.register("verifyReleaseSigningConfig") {
    doLast {
        val releaseSigning = android.signingConfigs.getByName("release")
        val allowDebug = (project.findProperty("lmcpAllowDebugReleaseSigning")?.toString() ?: "false")
            .trim()
            .equals("true", ignoreCase = true)
        if (releaseSigning.storeFile?.isFile != true && !allowDebug) {
            throw GradleException("Missing ANDROID_KEYSTORE_PATH for release build (fail-closed)")
        }
    }
}

tasks.configureEach {
    if (
        name == "validateSigningRelease" ||
        name == "assembleRelease" ||
        name == "bundleRelease" ||
        name == "packageRelease"
    ) {
        dependsOn(verifyReleaseSigningConfig)
    }
}

dependencies {
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("com.google.zxing:core:3.5.3")
}
