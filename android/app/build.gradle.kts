plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.gamefin.server"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.gamefin.server"
        minSdk = 26
        targetSdk = 34
        versionCode = 39
        versionName = "0.10.10"
    }

    signingConfigs {
        create("gamefin") {
            storeFile = file("gamefin-signing.jks")
            storePassword = System.getenv("GAMEFIN_KEYSTORE_PASS") ?: "gamefin2026"
            keyAlias = System.getenv("GAMEFIN_KEY_ALIAS") ?: "gamefin"
            keyPassword = System.getenv("GAMEFIN_KEY_PASS") ?: "gamefin2026"
        }
    }

    buildTypes {
        debug {
            signingConfig = signingConfigs.getByName("gamefin")
        }
        release {
            signingConfig = signingConfigs.getByName("gamefin")
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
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
        resources {
            excludes += listOf(
                "META-INF/INDEX.LIST",
                "META-INF/io.netty.versions.properties",
                "META-INF/DEPENDENCIES",
                "META-INF/LICENSE*",
                "META-INF/NOTICE*"
            )
        }
    }
}

val ktorVersion = "2.3.12"

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")

    // Embedded HTTP Server (Ktor CIO - pure Kotlin, works natively on Android)
    implementation("io.ktor:ktor-server-core:$ktorVersion")
    implementation("io.ktor:ktor-server-cio:$ktorVersion")
    implementation("io.ktor:ktor-server-cors:$ktorVersion")
    implementation("io.ktor:ktor-server-partial-content:$ktorVersion")
    implementation("io.ktor:ktor-server-auto-head-response:$ktorVersion")
    implementation("org.slf4j:slf4j-android:1.7.36")
}
