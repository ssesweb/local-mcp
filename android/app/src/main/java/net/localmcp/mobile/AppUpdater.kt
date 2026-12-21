package net.localmcp.mobile

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

data class AndroidUpdateManifest(
    val channel: String,
    val versionCode: Long,
    val versionName: String,
    val apkName: String,
    val downloadUrl: String,
    val sha256: String,
    val sizeBytes: Long,
    val publishedAt: String,
    val mirrors: List<String> = emptyList(),
    val releasePage: String = "",
    val summary: String = "",
    val summaryI18nJson: String = "",
    val highlights: List<String> = emptyList(),
    val notes: List<String> = emptyList(),
    val notesI18nJson: String = ""
)

class AppUpdater(
    context: Context,
    private val deviceStore: SecureDeviceStore,
    private val onStateChanged: (String) -> Unit,
    private val onInstallIntentReady: (Intent) -> Unit,
    private val onPermissionSettingsNeeded: (Intent) -> Unit
) {
    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val executor: ExecutorService = Executors.newSingleThreadExecutor()
    private val stateLock = Any()

    val currentVersionCode: Long
    val currentVersionName: String
    val buildChannel: String

    private var channel: String
    private var status: String = STATUS_IDLE
    private var latestManifest: AndroidUpdateManifest? = null
    private var downloadedBytes: Long = 0L
    private var totalBytes: Long = 0L
    private var progress: Int = 0
    private var viaProxy: Boolean = false
    private var dismissedVersionCode: Long = 0L
    private var lastManualCheck: Boolean = false
    private var errorCode: String = ""
    private var errorMessage: String = ""
    private var lastAttemptMs: Long = 0L
    private var verifiedApkPath: String = ""
    private var verifiedApkSha256: String = ""
    private var pendingInstallApkPath: String = ""
    private var pendingInstallSha256: String = ""

    init {
        val pkgInfo = try {
            appContext.packageManager.getPackageInfo(appContext.packageName, 0)
        } catch (_: Exception) {
            null
        }
        currentVersionCode = if (pkgInfo != null) PackageInfoCompat.getLongVersionCode(pkgInfo) else 30000L
        currentVersionName = pkgInfo?.versionName?.takeIf { it.isNotBlank() } ?: "0.3.0-preview"
        buildChannel = normalizeChannel(
            try {
                appContext.getString(R.string.app_update_channel)
            } catch (_: Exception) {
                CHANNEL_PREVIEW
            }
        )
        channel = normalizeChannel(prefs.getString(KEY_CHANNEL, buildChannel) ?: buildChannel)
        dismissedVersionCode = prefs.getLong(KEY_DISMISSED_CODE, 0L)

        executor.execute {
            cleanupUpdatesDir()
        }
    }

    fun getChannel(): String = synchronized(stateLock) { channel }

    fun setChannel(rawChannel: String): String {
        val normalized = normalizeChannel(rawChannel)
        val changed = synchronized(stateLock) {
            if (channel == normalized) {
                false
            } else {
                channel = normalized
                prefs.edit()
                    .putString(KEY_CHANNEL, normalized)
                    .putLong(KEY_LAST_CHECK_MS, 0L)
                    .putLong(KEY_DISMISSED_CODE, 0L)
                    .apply()
                dismissedVersionCode = 0L
                latestManifest = null
                verifiedApkPath = ""
                verifiedApkSha256 = ""
                pendingInstallApkPath = ""
                pendingInstallSha256 = ""
                status = STATUS_IDLE
                downloadedBytes = 0L
                totalBytes = 0L
                progress = 0
                errorCode = ""
                errorMessage = ""
                true
            }
        }
        if (changed) {
            emitState()
            checkForUpdates(manual = true)
        }
        return normalized
    }

    fun getStateJson(): String = synchronized(stateLock) { buildStateJsonLocked() }

    fun dismissCurrentUpdate() {
        synchronized(stateLock) {
            val latestCode = latestManifest?.versionCode ?: 0L
            if (latestCode > 0L) {
                dismissedVersionCode = latestCode
                prefs.edit().putLong(KEY_DISMISSED_CODE, latestCode).apply()
            }
        }
        emitState()
    }

    fun checkIfDue(manual: Boolean = false) {
        if (manual) {
            checkForUpdates(manual = true)
            return
        }
        val now = System.currentTimeMillis()
        val lastSuccessMs = prefs.getLong(KEY_LAST_CHECK_MS, 0L)
        val shouldRun = synchronized(stateLock) {
            if (isBusyLocked()) {
                false
            } else if (lastSuccessMs > 0L && now - lastSuccessMs < AUTO_CHECK_INTERVAL_MS) {
                false
            } else if (lastAttemptMs > 0L && now - lastAttemptMs < AUTO_RETRY_BACKOFF_MS) {
                false
            } else {
                true
            }
        }
        if (shouldRun) {
            checkForUpdates(manual = false)
        }
    }

    fun checkForUpdates(manual: Boolean) {
        val targetChannel = synchronized(stateLock) {
            if (isBusyLocked()) return
            status = STATUS_CHECKING
            lastManualCheck = manual
            lastAttemptMs = System.currentTimeMillis()
            errorCode = ""
            errorMessage = ""
            if (manual) {
                dismissedVersionCode = 0L
                prefs.edit().putLong(KEY_DISMISSED_CODE, 0L).apply()
            }
            channel
        }
        emitState()

        executor.execute {
            try {
                val fetched = fetchBestManifest(targetChannel, manual)
                val manifest = fetched.first
                val usedProxy = fetched.second
                synchronized(stateLock) {
                    if (channel != targetChannel) return@execute
                    prefs.edit().putString(KEY_CHANNEL, targetChannel).putLong(KEY_LAST_CHECK_MS, System.currentTimeMillis()).apply()
                    viaProxy = usedProxy
                    if (manifest.versionCode > currentVersionCode) {
                        latestManifest = manifest
                        totalBytes = manifest.sizeBytes
                        downloadedBytes = 0L
                        progress = 0
                        status = STATUS_AVAILABLE
                    } else {
                        latestManifest = manifest
                        status = if (manual) STATUS_UP_TO_DATE else STATUS_IDLE
                    }
                    errorCode = ""
                    errorMessage = ""
                }
                emitState()
            } catch (err: Exception) {
                synchronized(stateLock) {
                    if (channel != targetChannel) return@execute
                    if (manual) {
                        status = STATUS_ERROR
                        val msg = err.message ?: "Network error"
                        errorCode = if (msg.contains("404")) "not_found" else "check_failed"
                        errorMessage = msg.take(140)
                    } else {
                        status = STATUS_IDLE
                        errorCode = ""
                        errorMessage = ""
                    }
                }
                emitState()
            }
        }
    }

    fun startUpdate(activity: Activity) {
        val activityRef = java.lang.ref.WeakReference(activity)
        val snapshot = synchronized(stateLock) {
            if (status == STATUS_DOWNLOADING || status == STATUS_VERIFYING) return
            val manifest = latestManifest ?: return
            if (manifest.versionCode <= currentVersionCode) return
            val existingVerified = verifiedApkPath.takeIf {
                it.isNotBlank() && verifiedApkSha256 == manifest.sha256 && File(it).isFile
            }
            Triple(manifest, existingVerified, manifest.channel)
        }
        val manifest = snapshot.first
        val existingVerifiedPath = snapshot.second
        val targetChannel = snapshot.third

        if (existingVerifiedPath != null) {
            executor.execute {
                val existingFile = File(existingVerifiedPath)
                if (verifyDownloadedApk(existingFile, manifest.sha256)) {
                    val act = activityRef.get()?.takeIf { !it.isFinishing && !it.isDestroyed }
                    if (act != null) {
                        dispatchInstallFlow(act, existingFile, manifest.sha256)
                    }
                } else {
                    existingFile.delete()
                    synchronized(stateLock) {
                        verifiedApkPath = ""
                        verifiedApkSha256 = ""
                    }
                    downloadVerifyAndInstall(activityRef, manifest, targetChannel)
                }
            }
            return
        }

        executor.execute {
            downloadVerifyAndInstall(activityRef, manifest, targetChannel)
        }
    }

    fun onActivityResumed(activity: Activity) {
        val pending = synchronized(stateLock) {
            if (pendingInstallApkPath.isBlank() || pendingInstallSha256.isBlank()) {
                null
            } else {
                Pair(pendingInstallApkPath, pendingInstallSha256)
            }
        } ?: return

        val canInstall = Build.VERSION.SDK_INT < Build.VERSION_CODES.O ||
            activity.packageManager.canRequestPackageInstalls()
        if (!canInstall) {
            synchronized(stateLock) {
                pendingInstallApkPath = ""
                pendingInstallSha256 = ""
                status = STATUS_AVAILABLE
                errorCode = "permission_denied"
                errorMessage = "Install permission not granted"
            }
            emitState()
            return
        }

        synchronized(stateLock) {
            pendingInstallApkPath = ""
            pendingInstallSha256 = ""
            status = STATUS_VERIFYING
            errorCode = ""
            errorMessage = ""
        }
        emitState()

        executor.execute {
            val apkFile = File(pending.first)
            val expectedSha = pending.second
            if (!apkFile.isFile || !verifyDownloadedApk(apkFile, expectedSha)) {
                apkFile.delete()
                synchronized(stateLock) {
                    verifiedApkPath = ""
                    verifiedApkSha256 = ""
                    status = STATUS_ERROR
                    errorCode = "sha256_mismatch"
                    errorMessage = "Cached APK verification failed"
                }
                emitState()
                return@execute
            }
            dispatchInstallFlow(activity, apkFile, expectedSha)
        }
    }

    fun shutdown() {
        try {
            executor.shutdownNow()
        } catch (_: Exception) {
        }
    }

    private fun downloadVerifyAndInstall(
        activityRef: java.lang.ref.WeakReference<Activity>,
        manifest: AndroidUpdateManifest,
        targetChannel: String
    ) {
        synchronized(stateLock) {
            status = STATUS_DOWNLOADING
            downloadedBytes = 0L
            totalBytes = manifest.sizeBytes
            progress = 0
            errorCode = ""
            errorMessage = ""
        }
        emitState()

        val updatesDir = File(appContext.cacheDir, UPDATES_SUBDIR).apply { mkdirs() }
        val tmpFile = File(updatesDir, "update-${manifest.versionCode}.apk.tmp")
        val finalFile = File(updatesDir, "localmcp-${manifest.channel}-${manifest.versionCode}.apk")

        try {
            val usedProxy = downloadApkWithFallback(manifest, targetChannel, tmpFile)
            synchronized(stateLock) {
                viaProxy = usedProxy
                status = STATUS_VERIFYING
                progress = 100
            }
            emitState()

            if (!verifyDownloadedApk(tmpFile, manifest.sha256)) {
                tmpFile.delete()
                synchronized(stateLock) {
                    status = STATUS_ERROR
                    errorCode = "sha256_mismatch"
                    errorMessage = "SHA-256 verification failed"
                }
                emitState()
                return
            }

            if (finalFile.exists()) {
                finalFile.delete()
            }
            if (!tmpFile.renameTo(finalFile)) {
                tmpFile.copyTo(finalFile, overwrite = true)
                tmpFile.delete()
            }

            synchronized(stateLock) {
                verifiedApkPath = finalFile.absolutePath
                verifiedApkSha256 = manifest.sha256
            }
            val act = activityRef.get()?.takeIf { !it.isFinishing && !it.isDestroyed }
            if (act != null) {
                dispatchInstallFlow(act, finalFile, manifest.sha256)
            }
        } catch (err: Exception) {
            tmpFile.delete()
            synchronized(stateLock) {
                status = STATUS_ERROR
                errorCode = "download_failed"
                errorMessage = (err.message ?: "Download failed").take(140)
            }
            emitState()
        }
    }

    private fun dispatchInstallFlow(activity: Activity, apkFile: File, expectedSha256: String) {
        val needsPerm = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !activity.packageManager.canRequestPackageInstalls()
        if (needsPerm) {
            synchronized(stateLock) {
                pendingInstallApkPath = apkFile.absolutePath
                pendingInstallSha256 = expectedSha256
                status = STATUS_PERMISSION_REQUIRED
                errorCode = ""
                errorMessage = ""
            }
            emitState()
            val settingsIntent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${appContext.packageName}")
            )
            onPermissionSettingsNeeded(settingsIntent)
            return
        }

        val apkUri = FileProvider.getUriForFile(
            appContext,
            "${appContext.packageName}.fileprovider",
            apkFile
        )
        val installIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(apkUri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        synchronized(stateLock) {
            status = STATUS_INSTALLING
            errorCode = ""
            errorMessage = ""
        }
        emitState()
        onInstallIntentReady(installIntent)
    }

    private fun fetchBestManifest(targetChannel: String, manual: Boolean): Pair<AndroidUpdateManifest, Boolean> {
        val channels = if (targetChannel == CHANNEL_PREVIEW) listOf(CHANNEL_PREVIEW, CHANNEL_STABLE) else listOf(CHANNEL_STABLE)
        return AndroidUpdateSelection.select(channels, { fetchManifestWithFallback(it, manual) }) { a, b ->
            AndroidUpdateSelection.compare(a.first.versionCode, a.first.versionName, b.first.versionCode, b.first.versionName)
        }
    }

    private fun fetchManifestWithFallback(targetChannel: String, manual: Boolean): Pair<AndroidUpdateManifest, Boolean> {
        val active = deviceStore.getActiveDevice()
        if (active != null && hasDeviceCredential(active) && EndpointPolicy.isAllowedNetworkUrl(active.origin)) {
            val proxyUrl = buildString {
                append(active.origin.trimEnd('/'))
                append("/api/mobile/update-manifest?channel=")
                append(targetChannel)
                append("&sourceChannel=1")
                if (manual) append("&refresh=1")
            }
            try {
                val raw = fetchSmallTextFromProxy(proxyUrl, active)
                val proxyChannel = JSONObject(raw).optString("channel", "").trim().lowercase(Locale.US)
                if (proxyChannel != targetChannel && !(targetChannel == CHANNEL_PREVIEW && proxyChannel == CHANNEL_STABLE)) {
                    throw IOException("Manifest channel mismatch")
                }
                val parsed = parseAndValidateManifest(raw, proxyChannel)
                return Pair(parsed, true)
            } catch (_: Exception) {
            }
        }

        val directUrl = if (targetChannel == CHANNEL_STABLE) STABLE_MANIFEST_URL else PREVIEW_MANIFEST_URL
        val manifestCandidates = buildReleaseCandidates(directUrl)
        var lastManifestErr: Exception? = null
        for (candidateUrl in manifestCandidates) {
            try {
                val raw = fetchSmallTextFromGitHub(candidateUrl)
                val parsed = parseAndValidateManifest(raw, targetChannel)
                return Pair(parsed, false)
            } catch (err: Exception) {
                lastManifestErr = err
            }
        }
        throw lastManifestErr ?: IOException("Failed to fetch update manifest")
    }

    private fun downloadApkWithFallback(
        manifest: AndroidUpdateManifest,
        targetChannel: String,
        destFile: File
    ): Boolean {
        val active = deviceStore.getActiveDevice()
        if (active != null && hasDeviceCredential(active) && EndpointPolicy.isAllowedNetworkUrl(active.origin)) {
            val proxyUrl = "${active.origin.trimEnd('/')}/api/mobile/update-apk?channel=$targetChannel"
            try {
                destFile.delete()
                val conn = openProxyConnection(proxyUrl, active, connectTimeoutMs = 8_000, readTimeoutMs = 25_000)
                try {
                    if (conn.responseCode == HttpURLConnection.HTTP_OK) {
                        streamResponseToFile(conn, destFile, manifest.sizeBytes)
                        if (verifyDownloadedApk(destFile, manifest.sha256)) return true
                        destFile.delete()
                    }
                } finally {
                    conn.disconnect()
                }
            } catch (_: Exception) {
                destFile.delete()
            }
        }

        val apkCandidates = buildReleaseCandidates(
            manifest.downloadUrl,
            extraMirrors = manifest.mirrors,
            includeCnMirror = true
        )
        var lastApkErr: Exception? = null
        for ((idx, candidateUrl) in apkCandidates.withIndex()) {
            destFile.delete()
            try {
                val conn = openAllowlistedGitHubConnection(
                    candidateUrl,
                    accept = "application/vnd.android.package-archive, application/octet-stream",
                    connectTimeoutMs = 10_000,
                    readTimeoutMs = 30_000,
                    extraMirrors = manifest.mirrors
                )
                try {
                    if (conn.responseCode != HttpURLConnection.HTTP_OK) {
                        throw IOException("HTTP ${conn.responseCode}")
                    }
                    streamResponseToFile(conn, destFile, manifest.sizeBytes)
                } finally {
                    conn.disconnect()
                }
                if (idx < apkCandidates.lastIndex && !verifyDownloadedApk(destFile, manifest.sha256)) {
                    destFile.delete()
                    lastApkErr = IOException("Mirror SHA-256 verification failed")
                    continue
                }
                return false
            } catch (err: Exception) {
                destFile.delete()
                lastApkErr = err
            }
        }
        throw lastApkErr ?: IOException("Failed to download APK")
    }

    private fun streamResponseToFile(conn: HttpURLConnection, destFile: File, fallbackTotalBytes: Long) {
        val declaredLen = conn.contentLengthLong
        if (declaredLen > MAX_APK_BYTES) {
            throw IOException("APK exceeds 8 MB limit")
        }
        val expectedTotal = if (declaredLen > 0L) declaredLen else fallbackTotalBytes
        val buf = ByteArray(8192)
        var written = 0L
        var lastEmitMs = 0L
        var lastPct = -1

        conn.inputStream.use { input ->
            FileOutputStream(destFile).use { output ->
                while (true) {
                    val read = input.read(buf)
                    if (read <= 0) break
                    written += read
                    if (written > MAX_APK_BYTES) {
                        throw IOException("APK exceeds 8 MB limit")
                    }
                    output.write(buf, 0, read)

                    val pct = if (expectedTotal > 0L) {
                        ((written * 100L) / expectedTotal).toInt().coerceIn(0, 99)
                    } else {
                        0
                    }
                    val now = System.currentTimeMillis()
                    if (pct != lastPct && (now - lastEmitMs >= 120L || pct - lastPct >= 5)) {
                        lastEmitMs = now
                        lastPct = pct
                        synchronized(stateLock) {
                            downloadedBytes = written
                            totalBytes = expectedTotal
                            progress = pct
                        }
                        emitState()
                    }
                }
                output.flush()
            }
        }
        if (written <= 0L) {
            throw IOException("Empty APK payload")
        }
        synchronized(stateLock) {
            downloadedBytes = written
            totalBytes = if (expectedTotal > 0L) expectedTotal else written
            progress = 100
        }
        emitState()
    }

    private fun fetchSmallTextFromProxy(urlStr: String, active: DeviceRecord): String {
        val conn = openProxyConnection(urlStr, active, connectTimeoutMs = 6_000, readTimeoutMs = 8_000)
        try {
            if (conn.responseCode != HttpURLConnection.HTTP_OK) {
                throw IOException("Proxy HTTP ${conn.responseCode}")
            }
            return readBoundedText(conn, MAX_MANIFEST_BYTES)
        } finally {
            conn.disconnect()
        }
    }

    private fun fetchSmallTextFromGitHub(urlStr: String): String {
        val conn = openAllowlistedGitHubConnection(
            urlStr,
            accept = "application/json",
            connectTimeoutMs = 8_000,
            readTimeoutMs = 12_000
        )
        try {
            if (conn.responseCode != HttpURLConnection.HTTP_OK) {
                throw IOException("GitHub HTTP ${conn.responseCode}")
            }
            return readBoundedText(conn, MAX_MANIFEST_BYTES)
        } finally {
            conn.disconnect()
        }
    }

    private fun openProxyConnection(
        urlStr: String,
        active: DeviceRecord,
        connectTimeoutMs: Int,
        readTimeoutMs: Int
    ): HttpURLConnection {
        if (!EndpointPolicy.isAllowedNetworkUrl(urlStr)) {
            throw IOException("Blocked proxy URL")
        }
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            instanceFollowRedirects = false
            connectTimeout = connectTimeoutMs
            readTimeout = readTimeoutMs
            setRequestProperty("Accept", "application/json, application/vnd.android.package-archive")
            setRequestProperty("User-Agent", "LocalMCPAndroid/$currentVersionName")
            setRequestProperty("X-LocalMCP-Client", "android")
            if (active.token.isNotBlank()) {
                setRequestProperty("Authorization", "Bearer ${active.token}")
            }
            if (active.peerToken.isNotBlank()) {
                setRequestProperty("x-peer-token", active.peerToken)
            }
        }
        conn.connect()
        return conn
    }

    private fun openAllowlistedGitHubConnection(
        initialUrl: String,
        accept: String,
        connectTimeoutMs: Int,
        readTimeoutMs: Int,
        extraMirrors: List<String> = emptyList()
    ): HttpURLConnection {
        if (!isAllowedGitHubReleaseUrl(initialUrl, isInitial = true, extraMirrors = extraMirrors)) {
            throw IOException("Disallowed update URL")
        }
        var current = initialUrl
        for (hop in 0..MAX_REDIRECTS) {
            val conn = (URL(current).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                instanceFollowRedirects = false
                connectTimeout = connectTimeoutMs
                readTimeout = readTimeoutMs
                setRequestProperty("Accept", accept)
                setRequestProperty("User-Agent", "LocalMCPAndroid/$currentVersionName")
            }
            conn.connect()
            val code = conn.responseCode
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                val loc = conn.getHeaderField("Location")?.trim() ?: ""
                conn.disconnect()
                if (hop >= MAX_REDIRECTS || loc.isEmpty()) {
                    throw IOException("Invalid redirect")
                }
                val resolved = URL(URL(current), loc).toString()
                if (!isAllowedGitHubReleaseUrl(resolved, isInitial = false, extraMirrors = extraMirrors)) {
                    throw IOException("Blocked redirect host")
                }
                current = resolved
                continue
            }
            return conn
        }
        throw IOException("Too many redirects")
    }

    private fun readBoundedText(conn: HttpURLConnection, maxBytes: Int): String {
        val declared = conn.contentLengthLong
        if (declared > maxBytes) {
            throw IOException("Response exceeds size cap")
        }
        val out = ByteArrayOutputStream()
        val buf = ByteArray(4096)
        conn.inputStream.use { input ->
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                if (out.size() + n > maxBytes) {
                    throw IOException("Response exceeds size cap")
                }
                out.write(buf, 0, n)
            }
        }
        return out.toString(StandardCharsets.UTF_8.name())
    }

    private fun verifyDownloadedApk(file: File, expectedHexSha256: String): Boolean {
        if (!file.isFile) return false
        val len = file.length()
        if (len < 4L || len > MAX_APK_BYTES) return false
        val expectedBytes = hexToBytes(expectedHexSha256) ?: return false
        return try {
            val digest = MessageDigest.getInstance("SHA-256")
            val buf = ByteArray(8192)
            var checkedMagic = false
            FileInputStream(file).use { input ->
                while (true) {
                    val read = input.read(buf)
                    if (read <= 0) break
                    if (!checkedMagic) {
                        if (read < 4 || buf[0] != 0x50.toByte() || buf[1] != 0x4B.toByte() ||
                            buf[2] != 0x03.toByte() || buf[3] != 0x04.toByte()
                        ) {
                            return false
                        }
                        checkedMagic = true
                    }
                    digest.update(buf, 0, read)
                }
            }
            MessageDigest.isEqual(digest.digest(), expectedBytes)
        } catch (_: Exception) {
            false
        }
    }

    private fun parseAndValidateManifest(rawJson: String, expectedChannel: String): AndroidUpdateManifest {
        val obj = JSONObject(rawJson)
        val ch = obj.optString("channel", "").trim().lowercase(Locale.US)
        if (ch != expectedChannel) {
            throw IOException("Manifest channel mismatch")
        }
        val versionCode = obj.optLong("versionCode", 0L)
        if (versionCode <= 0L || versionCode > Int.MAX_VALUE.toLong()) {
            throw IOException("Invalid versionCode")
        }
        val versionName = obj.optString("versionName", "").trim()
        if (versionName.isEmpty() || versionName.length > 64) {
            throw IOException("Invalid versionName")
        }
        val apkName = obj.optString("apkName", "").trim()
        if (!APK_NAME_REGEX.matches(apkName)) {
            throw IOException("Invalid apkName")
        }
        val downloadUrl = obj.optString("downloadUrl", "").trim()
        if (!isAllowedGitHubReleaseUrl(downloadUrl, isInitial = true) || !downloadUrl.endsWith(".apk")) {
            throw IOException("Disallowed downloadUrl")
        }
        val sha256 = obj.optString("sha256", "").trim().lowercase(Locale.US)
        if (!SHA256_REGEX.matches(sha256)) {
            throw IOException("Invalid sha256")
        }
        val sizeBytes = obj.optLong("sizeBytes", 0L)
        if (sizeBytes <= 0L || sizeBytes > MAX_APK_BYTES) {
            throw IOException("Invalid sizeBytes")
        }
        val publishedAt = obj.optString("publishedAt", "").trim()
        val parsedMirrors = mutableListOf<String>()
        val mirrorsArr = obj.optJSONArray("mirrors")
        if (mirrorsArr != null) {
            val limit = minOf(mirrorsArr.length(), MAX_MIRROR_URLS)
            for (i in 0 until limit) {
                val normalized = normalizeMirrorBaseUrl(mirrorsArr.optString(i, ""))
                if (normalized != null && !parsedMirrors.contains(normalized)) {
                    parsedMirrors.add(normalized)
                }
            }
        }
        val parseNoteList = { arr: JSONArray?, maxCount: Int ->
            val out = mutableListOf<String>()
            if (arr != null) {
                val limit = minOf(arr.length(), maxCount)
                for (i in 0 until limit) {
                    val item = arr.optString(i, "").replace(Regex("[\\r\\n\\t]+"), " ").trim().take(300)
                    if (item.isNotEmpty()) out.add(item)
                }
            }
            out
        }
        val rawReleasePage = obj.optString("releasePage", "").trim()
        val releasePage = if (
            rawReleasePage.startsWith("https://github.com/ssesweb/local-mcp/", ignoreCase = true) ||
            rawReleasePage.startsWith("https://localmcp.net/", ignoreCase = true)
        ) {
            rawReleasePage.take(260)
        } else {
            ""
        }
        val summary = obj.optString("summary", "").replace(Regex("[\\r\\n\\t]+"), " ").trim().take(240)
        val summaryI18nObj = obj.optJSONObject("summaryI18n")
        val summaryI18nClean = JSONObject()
        if (summaryI18nObj != null) {
            val keys = summaryI18nObj.keys()
            while (keys.hasNext() && summaryI18nClean.length() < 12) {
                val k = keys.next().trim()
                val v = summaryI18nObj.optString(k, "").replace(Regex("[\\r\\n\\t]+"), " ").trim().take(240)
                if (k.isNotEmpty() && v.isNotEmpty()) summaryI18nClean.put(k, v)
            }
        }
        val notesI18nObj = obj.optJSONObject("notesI18n")
        val notesI18nClean = JSONObject()
        if (notesI18nObj != null) {
            val keys = notesI18nObj.keys()
            while (keys.hasNext() && notesI18nClean.length() < 12) {
                val k = keys.next().trim()
                val list = parseNoteList(notesI18nObj.optJSONArray(k), 12)
                if (k.isNotEmpty() && list.isNotEmpty()) {
                    val arrOut = JSONArray()
                    list.forEach { arrOut.put(it) }
                    notesI18nClean.put(k, arrOut)
                }
            }
        }
        return AndroidUpdateManifest(
            channel = ch,
            versionCode = versionCode,
            versionName = versionName,
            apkName = apkName,
            downloadUrl = downloadUrl,
            sha256 = sha256,
            sizeBytes = sizeBytes,
            publishedAt = publishedAt,
            mirrors = parsedMirrors,
            releasePage = releasePage,
            summary = summary,
            summaryI18nJson = if (summaryI18nClean.length() > 0) summaryI18nClean.toString() else "",
            highlights = parseNoteList(obj.optJSONArray("highlights"), 10),
            notes = parseNoteList(obj.optJSONArray("notes"), 12),
            notesI18nJson = if (notesI18nClean.length() > 0) notesI18nClean.toString() else ""
        )
    }

    private fun cleanupUpdatesDir() {
        try {
            val dir = File(appContext.cacheDir, UPDATES_SUBDIR)
            if (!dir.isDirectory) return
            dir.listFiles()?.forEach { f ->
                if (f.isFile && (f.name.endsWith(".apk") || f.name.endsWith(".tmp"))) {
                    f.delete()
                }
            }
        } catch (_: Exception) {
        }
    }

    private fun hasDeviceCredential(device: DeviceRecord): Boolean {
        return device.token.isNotBlank() || device.peerToken.isNotBlank()
    }

    private fun isBusyLocked(): Boolean {
        return status == STATUS_CHECKING || status == STATUS_DOWNLOADING || status == STATUS_VERIFYING
    }

    private fun emitState() {
        val json = synchronized(stateLock) { buildStateJsonLocked() }
        onStateChanged(json)
    }

    private fun buildStateJsonLocked(): String {
        val m = latestManifest
        val dismissed = m != null && dismissedVersionCode > 0L && dismissedVersionCode == m.versionCode
        return JSONObject().apply {
            put("status", status)
            put("channel", channel)
            put("buildChannel", buildChannel)
            put("currentVersionName", currentVersionName)
            put("currentVersionCode", currentVersionCode)
            put("latestVersionName", m?.versionName ?: "")
            put("latestVersionCode", m?.versionCode ?: 0L)
            put("apkName", m?.apkName ?: "")
            put("sizeBytes", m?.sizeBytes ?: totalBytes)
            put("downloadedBytes", downloadedBytes)
            put("progress", progress)
            put("viaProxy", viaProxy)
            put("dismissed", dismissed)
            put("manual", lastManualCheck)
            put("errorCode", errorCode)
            put("errorMessage", errorMessage)
            put("releasePage", m?.releasePage ?: "")
            put("summary", m?.summary ?: "")
            put(
                "summaryI18n",
                if (!m?.summaryI18nJson.isNullOrBlank()) {
                    try { JSONObject(m!!.summaryI18nJson) } catch (_: Exception) { JSONObject() }
                } else {
                    JSONObject()
                }
            )
            put("highlights", JSONArray().apply { m?.highlights?.forEach { put(it) } })
            put("notes", JSONArray().apply { m?.notes?.forEach { put(it) } })
            put(
                "notesI18n",
                if (!m?.notesI18nJson.isNullOrBlank()) {
                    try { JSONObject(m!!.notesI18nJson) } catch (_: Exception) { JSONObject() }
                } else {
                    JSONObject()
                }
            )
        }.toString()
    }

    companion object {
        const val CHANNEL_PREVIEW = "preview"
        const val CHANNEL_STABLE = "stable"

        const val STATUS_IDLE = "idle"
        const val STATUS_CHECKING = "checking"
        const val STATUS_UP_TO_DATE = "up_to_date"
        const val STATUS_AVAILABLE = "available"
        const val STATUS_DOWNLOADING = "downloading"
        const val STATUS_VERIFYING = "verifying"
        const val STATUS_PERMISSION_REQUIRED = "permission_required"
        const val STATUS_INSTALLING = "installing"
        const val STATUS_ERROR = "error"

        private const val PREFS_NAME = "localmcp_updater"
        private const val KEY_CHANNEL = "channel"
        private const val KEY_LAST_CHECK_MS = "last_check_ms"
        private const val KEY_DISMISSED_CODE = "dismissed_version_code"

        private const val UPDATES_SUBDIR = "updates"
        private const val AUTO_CHECK_INTERVAL_MS = 6L * 60L * 60L * 1000L
        private const val AUTO_RETRY_BACKOFF_MS = 5L * 60L * 1000L
        private const val MAX_MANIFEST_BYTES = 32 * 1024
        private const val MAX_APK_BYTES = 8L * 1024L * 1024L
        private const val MAX_REDIRECTS = 5

        private const val MAX_MIRROR_URLS = 16
        private const val CN_RELEASE_MIRROR_ORIGIN = "https://dl-cn.localmcp.quietphoenix.top"
        private const val RELEASE_MIRROR_ORIGIN = "https://dl.localmcp.net"
        private const val PREVIEW_MANIFEST_URL =
            "https://github.com/ssesweb/local-mcp/releases/download/preview/android-version.json"
        private const val STABLE_MANIFEST_URL =
            "https://github.com/ssesweb/local-mcp/releases/latest/download/android-version.json"

        private val ALLOWED_GITHUB_HOSTS = setOf(
            "dl-cn.localmcp.quietphoenix.top",
            "dl.localmcp.net",
            "github.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com",
            "github-releases.githubusercontent.com"
        )
        private val APK_NAME_REGEX = Regex("^[A-Za-z0-9._-]{1,120}\\.apk$")
        private val SHA256_REGEX = Regex("^[0-9a-f]{64}$")
        private val IPV4_REGEX = Regex("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$")

        fun normalizeChannel(raw: String?): String {
            return if (raw?.trim()?.lowercase(Locale.US) == CHANNEL_STABLE) CHANNEL_STABLE else CHANNEL_PREVIEW
        }

        private fun isPrivateOrReservedHost(rawHost: String?): Boolean {
            val host = rawHost?.trim()?.lowercase(Locale.US)?.removePrefix("[")?.removeSuffix("]")?.trimEnd('.') ?: ""
            if (host.isEmpty()) return true
            if (host == "localhost" ||
                host.endsWith(".localhost") ||
                host.endsWith(".local") ||
                host.endsWith(".internal") ||
                host.endsWith(".lan") ||
                host.endsWith(".home.arpa")
            ) {
                return true
            }
            if (host.contains(':')) return true
            val ipv4 = IPV4_REGEX.matchEntire(host)
            if (ipv4 != null) {
                val a = ipv4.groupValues[1].toIntOrNull() ?: return true
                val b = ipv4.groupValues[2].toIntOrNull() ?: return true
                val c = ipv4.groupValues[3].toIntOrNull() ?: return true
                val d = ipv4.groupValues[4].toIntOrNull() ?: return true
                if (a > 255 || b > 255 || c > 255 || d > 255) return true
                if (a == 0 || a == 10 || a == 127) return true
                if (a == 169 && b == 254) return true
                if (a == 172 && b in 16..31) return true
                if (a == 192 && b == 168) return true
                if (a == 100 && b in 64..127) return true
                if (a == 198 && (b == 18 || b == 19)) return true
                if (a >= 224) return true
                return false
            }
            return !host.contains('.')
        }

        fun normalizeMirrorBaseUrl(raw: String?): String? {
            val clean = raw?.trim() ?: return null
            if (clean.isEmpty() || clean.length > 2048) return null
            val lowerClean = clean.lowercase(Locale.US)
            if (clean.contains('\\') || clean.contains("..") ||
                lowerClean.contains("%2e%2e") || lowerClean.contains("%2e.") || lowerClean.contains(".%2e")
            ) {
                return null
            }
            val parsed = try {
                URL(clean)
            } catch (_: Exception) {
                return null
            }
            if (!parsed.protocol.equals("https", ignoreCase = true)) return null
            if (!parsed.userInfo.isNullOrEmpty() || !parsed.query.isNullOrEmpty() || !parsed.ref.isNullOrEmpty()) {
                return null
            }
            if (parsed.port != -1 && parsed.port != 443) return null
            val host = parsed.host?.lowercase(Locale.US) ?: return null
            if (isPrivateOrReservedHost(host)) return null
            val rawPath = (parsed.path ?: "").trimEnd('/')
            if (rawPath.contains('\\') || rawPath.contains("..") || rawPath.lowercase(Locale.US).contains("%2e%2e")) {
                return null
            }
            return if (rawPath.isEmpty()) "https://$host" else "https://$host$rawPath"
        }

        private fun extractReleaseRelativePath(rawUrl: String): String? {
            val parsed = try {
                URL(rawUrl.trim())
            } catch (_: Exception) {
                return null
            }
            val host = parsed.host?.lowercase(Locale.US) ?: return null
            val path = parsed.path ?: return null
            if (host == "github.com" && path.startsWith("/ssesweb/local-mcp/releases/")) {
                return path.removePrefix("/ssesweb/local-mcp")
            }
            if ((host == "dl.localmcp.net" || host == "dl-cn.localmcp.quietphoenix.top") &&
                path.startsWith("/releases/") && path.length > "/releases/".length
            ) {
                return path
            }
            return null
        }

        private fun buildUrlFromMirrorBase(base: String, relativePath: String): String {
            val cleanBase = base.trimEnd('/')
            return if (cleanBase.lowercase(Locale.US).endsWith("/https://github.com")) {
                "$cleanBase/ssesweb/local-mcp$relativePath"
            } else {
                "$cleanBase$relativePath"
            }
        }

        fun toMirrorReleaseUrl(rawUrl: String?, mirrorOrigin: String = RELEASE_MIRROR_ORIGIN): String? {
            val clean = rawUrl?.trim() ?: return null
            if (!isAllowedGitHubReleaseUrl(clean, isInitial = true)) return null
            val relativePath = extractReleaseRelativePath(clean) ?: return null
            val origin = mirrorOrigin.trimEnd('/')
            return if (relativePath.startsWith("/releases/")) "$origin$relativePath" else null
        }

        fun buildReleaseCandidates(
            primaryUrl: String,
            extraMirrors: List<String> = emptyList(),
            includeCnMirror: Boolean = true
        ): List<String> {
            val clean = primaryUrl.trim()
            val relativePath = extractReleaseRelativePath(clean)
            val isBinaryApk = clean.lowercase(Locale.US).endsWith(".apk")
            val normalizedMirrors = if (isBinaryApk) {
                extraMirrors.mapNotNull { normalizeMirrorBaseUrl(it) }.distinct().take(MAX_MIRROR_URLS)
            } else {
                emptyList()
            }
            val out = mutableListOf<String>()
            fun addIfAllowed(url: String?) {
                val candidate = url?.trim() ?: return
                if (candidate.isEmpty() || out.contains(candidate)) return
                if (isAllowedGitHubReleaseUrl(candidate, isInitial = true, extraMirrors = normalizedMirrors)) {
                    out.add(candidate)
                }
            }
            if (relativePath != null) {
                for (base in normalizedMirrors) {
                    addIfAllowed(buildUrlFromMirrorBase(base, relativePath))
                }
                if (includeCnMirror) {
                    addIfAllowed(toMirrorReleaseUrl(clean, CN_RELEASE_MIRROR_ORIGIN))
                }
                addIfAllowed(toMirrorReleaseUrl(clean, RELEASE_MIRROR_ORIGIN))
            }
            addIfAllowed(clean)
            return if (out.isNotEmpty()) out else listOf(clean)
        }

        fun isAllowedGitHubReleaseUrl(
            rawUrl: String?,
            isInitial: Boolean,
            extraMirrors: List<String> = emptyList()
        ): Boolean {
            val clean = rawUrl?.trim() ?: return false
            if (clean.isEmpty() || clean.length > 2048) return false
            val lowerClean = clean.lowercase(Locale.US)
            if (clean.contains('\\') || clean.contains("..") ||
                lowerClean.contains("%2e%2e") || lowerClean.contains("%2e.") || lowerClean.contains(".%2e")
            ) {
                return false
            }
            val parsed = try {
                URL(clean)
            } catch (_: Exception) {
                return false
            }
            if (!parsed.protocol.equals("https", ignoreCase = true)) return false
            if (!parsed.userInfo.isNullOrEmpty()) return false
            if (parsed.port != -1 && parsed.port != 443) return false
            val host = parsed.host?.lowercase(Locale.US) ?: return false
            val path = parsed.path ?: ""
            if (path.contains('\\') || path.contains("..") || path.lowercase(Locale.US).contains("%2e%2e")) {
                return false
            }
            if (ALLOWED_GITHUB_HOSTS.contains(host)) {
                if (host == "github.com") {
                    return path.startsWith("/ssesweb/local-mcp/releases/")
                }
                if (host == "dl.localmcp.net" || host == "dl-cn.localmcp.quietphoenix.top") {
                    return path.startsWith("/releases/") && path.length > "/releases/".length
                }
                return !isInitial
            }
            if (extraMirrors.isNotEmpty() && !isPrivateOrReservedHost(host)) {
                for (rawBase in extraMirrors) {
                    val base = normalizeMirrorBaseUrl(rawBase) ?: continue
                    val baseParsed = try {
                        URL(base)
                    } catch (_: Exception) {
                        continue
                    }
                    if (!host.equals(baseParsed.host ?: "", ignoreCase = true)) continue
                    val basePath = (baseParsed.path ?: "").trimEnd('/')
                    if (basePath.isEmpty() || path == basePath || path.startsWith("$basePath/")) {
                        return true
                    }
                }
            }
            return false
        }

        private fun hexToBytes(hex: String): ByteArray? {
            if (!SHA256_REGEX.matches(hex)) return null
            val out = ByteArray(32)
            for (i in 0 until 32) {
                val hi = Character.digit(hex[i * 2], 16)
                val lo = Character.digit(hex[i * 2 + 1], 16)
                if (hi < 0 || lo < 0) return null
                out[i] = ((hi shl 4) or lo).toByte()
            }
            return out
        }
    }
}
