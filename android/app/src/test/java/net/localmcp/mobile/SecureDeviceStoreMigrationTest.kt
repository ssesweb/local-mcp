package net.localmcp.mobile

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class SecureDeviceStoreMigrationTest {
    @Test
    fun mergeMissingFlutterDevices_neverOverwritesExistingTokenOrPeerToken() {
        val map = LinkedHashMap<String, DeviceRecord>()
        map["dev_office"] = DeviceRecord(
            deviceId = "dev_office",
            alias = "Office PC",
            origin = "http://192.168.1.20:24892",
            token = "real_keystore_bearer_token",
            peerToken = "real_keystore_peer_token",
            lastActiveAt = 1000L
        )

        val flutterDevices = JSONArray()
            .put(
                JSONObject()
                    .put("deviceId", "dev_office")
                    .put("alias", "Stripped Mirror Name")
                    .put("origin", "http://192.168.1.99:24892")
                    .put("token", "")
                    .put("peerToken", "")
            )
            .put(
                JSONObject()
                    .put("id", "dev_home")
                    .put("name", "Home Mac")
                    .put("origin", "https://home.example.com")
                    .put("token", "flutter_home_token")
                    .put("peerToken", "flutter_home_peer")
            )
            .toString()

        val (changed, nextActive) = SecureDeviceStore.mergeMissingFlutterDevices(
            target = map,
            currentActiveId = "dev_office",
            rawFlutterDevicesJson = flutterDevices,
            rawFlutterActiveId = "dev_home"
        )

        assertTrue(changed)
        assertEquals("dev_office", nextActive)
        assertEquals(2, map.size)

        val office = map["dev_office"]!!
        assertEquals("real_keystore_bearer_token", office.token)
        assertEquals("real_keystore_peer_token", office.peerToken)
        assertEquals("Office PC", office.alias)
        assertEquals("http://192.168.1.20:24892", office.origin)

        val home = map["dev_home"]!!
        assertEquals("Home Mac", home.alias)
        assertEquals("https://home.example.com", home.origin)
        assertEquals("flutter_home_token", home.token)
        assertEquals("flutter_home_peer", home.peerToken)
    }

    @Test
    fun mergeMissingFlutterDevices_adoptsFlutterActiveIdOnlyWhenNativeEmpty() {
        val map = LinkedHashMap<String, DeviceRecord>()
        val flutterDevices = JSONArray()
            .put(
                JSONObject()
                    .put("deviceId", "dev_only_flutter")
                    .put("alias", "Flutter Laptop")
                    .put("origin", "http://10.0.2.2:24892")
                    .put("token", "tok_123")
            )
            .toString()

        val (changed, nextActive) = SecureDeviceStore.mergeMissingFlutterDevices(
            target = map,
            currentActiveId = "",
            rawFlutterDevicesJson = flutterDevices,
            rawFlutterActiveId = "dev_only_flutter"
        )
        assertTrue(changed)
        assertEquals("dev_only_flutter", nextActive)
        assertEquals("tok_123", map["dev_only_flutter"]?.token)

        val (changedAgain, _) = SecureDeviceStore.mergeMissingFlutterDevices(
            target = map,
            currentActiveId = nextActive,
            rawFlutterDevicesJson = flutterDevices,
            rawFlutterActiveId = "dev_only_flutter"
        )
        assertFalse(changedAgain)
    }

    @Test
    fun mergeMissingFlutterDevices_rejectsMalformedJsonAndPlaintextPublicHttp() {
        val map = LinkedHashMap<String, DeviceRecord>()
        val (malformedChanged, malformedActive) = SecureDeviceStore.mergeMissingFlutterDevices(
            target = map,
            currentActiveId = "",
            rawFlutterDevicesJson = "{bad-json",
            rawFlutterActiveId = "dev_bad"
        )
        assertFalse(malformedChanged)
        assertEquals("", malformedActive)
        assertTrue(map.isEmpty())

        val mixed = JSONArray()
            .put(
                JSONObject()
                    .put("deviceId", "dev_public_http")
                    .put("alias", "Insecure Public")
                    .put("origin", "http://public.example.com:24892")
                    .put("token", "tok_should_drop")
            )
            .put(
                JSONObject()
                    .put("deviceId", "dev_js_scheme")
                    .put("origin", "javascript:alert(1)")
            )
            .put(
                JSONObject()
                    .put("deviceId", "dev_valid_https")
                    .put("origin", "https://ok.example.com")
                    .put("token", "tok_https")
            )
            .put(
                JSONObject()
                    .put("deviceId", "dev_valid_lan")
                    .put("origin", "http://192.168.1.10:24892")
                    .put("token", "tok_lan")
            )
            .toString()

        val (changed, nextActive) = SecureDeviceStore.mergeMissingFlutterDevices(
            target = map,
            currentActiveId = "",
            rawFlutterDevicesJson = mixed,
            rawFlutterActiveId = "dev_public_http"
        )
        assertTrue(changed)
        assertEquals("", nextActive)
        assertEquals(2, map.size)
        assertFalse(map.containsKey("dev_public_http"))
        assertFalse(map.containsKey("dev_js_scheme"))
        assertTrue(map.containsKey("dev_valid_https"))
        assertTrue(map.containsKey("dev_valid_lan"))
    }

    @Test
    fun removeDevice_doesNotResurrectFromFlutterPrefsAfterRestart() {
        val tmpDir = Files.createTempDirectory("lmcp_store_no_resurrect_").toFile()
        try {
            val storeFile = File(tmpDir, "localmcp_devices_v1.enc")
            var migratedPref = false
            val flutterJson = JSONArray()
                .put(
                    JSONObject()
                        .put("deviceId", "dev_flutter")
                        .put("alias", "Legacy PC")
                        .put("origin", "http://192.168.1.25:24892")
                        .put("token", "tok_legacy")
                )
                .toString()

            val first = SecureDeviceStore.createForTesting(
                storeFile = storeFile,
                flutterPrefsReader = { flutterJson to "dev_flutter" },
                migrationFlagReader = { migratedPref },
                migrationFlagWriter = { migratedPref = true }
            )
            assertEquals(1, first.listDevices().size)
            assertTrue(migratedPref)

            assertTrue(first.removeDevice("dev_flutter"))
            assertTrue(first.listDevices().isEmpty())

            // Simulate app restart with identical Flutter prefs and both persisted flag & encrypted payload flag
            val second = SecureDeviceStore.createForTesting(
                storeFile = storeFile,
                flutterPrefsReader = { flutterJson to "dev_flutter" },
                migrationFlagReader = { migratedPref },
                migrationFlagWriter = { migratedPref = true }
            )
            assertTrue(second.listDevices().isEmpty())

            // Even if native SharedPreferences flag is cleared, encrypted payload flutterMigrated=true prevents resurrection
            val third = SecureDeviceStore.createForTesting(
                storeFile = storeFile,
                flutterPrefsReader = { flutterJson to "dev_flutter" },
                migrationFlagReader = { false },
                migrationFlagWriter = { migratedPref = true }
            )
            assertTrue(third.listDevices().isEmpty())
        } finally {
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun loadFromDisk_whenDecryptFails_neverRunsFallbackOrOverwritesStoreFile() {
        val tmpDir = Files.createTempDirectory("lmcp_store_decrypt_fail_").toFile()
        try {
            val storeFile = File(tmpDir, "localmcp_devices_v1.enc")
            val sentinel = "CORRUPTED_OR_KEYSTORE_LOCKED_ENVELOPE"
            storeFile.writeText(sentinel)

            val flutterJson = JSONArray()
                .put(
                    JSONObject()
                        .put("deviceId", "dev_flutter")
                        .put("origin", "https://fallback.example.com")
                        .put("token", "tok_fallback")
                )
                .toString()

            var flagWrittenNull = false
            val storeNull = SecureDeviceStore.createForTesting(
                storeFile = storeFile,
                decryptor = { null },
                flutterPrefsReader = { flutterJson to "dev_flutter" },
                migrationFlagReader = { false },
                migrationFlagWriter = { flagWrittenNull = true }
            )
            assertTrue(storeNull.listDevices().isEmpty())
            assertEquals(sentinel, storeFile.readText())
            assertFalse(flagWrittenNull)

            var flagWrittenThrow = false
            val storeThrow = SecureDeviceStore.createForTesting(
                storeFile = storeFile,
                decryptor = { throw IllegalStateException("KEYSTORE_UNAVAILABLE") },
                flutterPrefsReader = { flutterJson to "dev_flutter" },
                migrationFlagReader = { false },
                migrationFlagWriter = { flagWrittenThrow = true }
            )
            assertTrue(storeThrow.listDevices().isEmpty())
            assertEquals(sentinel, storeFile.readText())
            assertFalse(flagWrittenThrow)
        } finally {
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun findDevice_matchesLastWorkingOrigin() {
        val tmpDir = Files.createTempDirectory("lmcp_store_find_last_working_").toFile()
        try {
            val storeFile = File(tmpDir, "localmcp_devices_v1.enc")
            val store = SecureDeviceStore.createForTesting(storeFile = storeFile)
            store.upsertDevice(
                DeviceRecord(
                    deviceId = "dev_workstation",
                    alias = "Studio PC",
                    origin = "https://relay.example.com",
                    lastWorkingOrigin = "http://192.168.10.50:24892",
                    token = "tok_ws"
                )
            )
            val found = store.findDevice(origin = "http://192.168.10.50:24892/")
            assertNotNull(found)
            assertEquals("dev_workstation", found?.deviceId)
        } finally {
            tmpDir.deleteRecursively()
        }
    }
}
