plugins {
    id("com.android.library")
}

android {
    namespace = "com.fcl.rendererx"
    compileSdk = 35
    ndkVersion = "27.0.12077973"

    defaultConfig {
        minSdk = 26
    }

    // FCL app module builds a custom "fordebug" variant. Provide the same
    // library variant so Gradle can resolve :FCLRendererX without fallback ambiguity.
    buildTypes {
        create("fordebug") {
            initWith(getByName("debug"))
        }
    }

    externalNativeBuild {
        cmake {
            path = file("CMakeLists.txt")
            version = "3.22.1"
        }
    }

    packaging {
        jniLibs {
            useLegacyPackaging = true
        }
    }
}
