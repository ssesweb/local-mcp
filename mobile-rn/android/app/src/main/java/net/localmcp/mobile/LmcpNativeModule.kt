package net.localmcp.mobile

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.provider.Settings
import android.util.Base64
import android.util.Log
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import com.facebook.react.bridge.ActivityEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import net.localmcp.mobile.phone.BridgeService
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.concurrent.Executors

class LmcpNativeModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext), ActivityEventListener {

    private val deviceStore = SecureDeviceStore(reactContext.applicationContext)
    private val notificationHelper = NotificationHelper(reactContext.applicationContext).also { it.ensureChannels() }
    private val ioExecutor = Executors.newFixedThreadPool(3)
    private val lanDiscovery = LanDiscoveryManager(reactContext.applicationContext) { peersJson ->
        emitEvent("lmcpLanPeersChanged", peersJson)
    }
    private val appUpdater = AppUpdater(
        context = reactContext.applicationContext,
        deviceStore = deviceStore,
        onStateChanged = { stateJson -> emitEvent("lmcpAppUpdateState", stateJson) },
        onInstallIntentReady = { intent ->
            reactContext.currentActivity?.runOnUiThread {
                runCatching { reactContext.currentActivity?.startActivity(intent) }
            }
        },
        onPermissionSettingsNeeded = { intent ->
            reactContext.currentActivity?.runOnUiThread {
                runCatching { reactContext.currentActivity?.startActivity(intent) }
            }
        },
    )

    private var pendingQrPromise: Promise? = null
    private var pendingPickPromise: Promise? = null
    private val avatarPickLock = Any()
    @Volatile
    private var pendingAvatarPromise: Promise? = null
    @Volatile
    private var pendingAvatarUploadParams: AvatarUploadParams? = null
    private var pendingCameraPromise: Promise? = null
    private var pendingCameraFile: File? = null

    private data class AvatarUploadParams(
        val origin: String,
        val bearerToken: String,
        val peerToken: String,
        val deviceId: String,
    )

    init {
        reactContext.addActivityEventListener(this)
        activeModuleRef = this
        if (restoredCameraPath.isNotEmpty()) {
            pendingCameraFile = File(restoredCameraPath)
            restoredCameraPath = ""
        }
        LmcpWorkspaceHost.setEventListener { name, payload ->
            emitEvent(name, payload)
        }
    }

    override fun getName(): String = "LmcpNative"

    override fun invalidate() {
        reactContext.removeActivityEventListener(this)
        pendingQrPromise?.resolve("")
        pendingQrPromise = null
        pendingPickPromise?.resolve(JSONObject().put("ok", false).put("code", "CANCELLED").toString())
        pendingPickPromise = null
        val staleAvatarPromise = synchronized(avatarPickLock) {
            val prev = pendingAvatarPromise
            pendingAvatarPromise = null
            pendingAvatarUploadParams = null
            prev
        }
        staleAvatarPromise?.resolve(JSONObject().put("ok", false).put("code", "CANCELLED").toString())
        pendingCameraPromise?.resolve(JSONObject().put("ok", false).put("code", "CANCELLED").toString())
        pendingCameraPromise = null
        pendingCameraFile = null
        if (activeModuleRef === this) activeModuleRef = null
        LmcpWorkspaceHost.setEventListener(null)
        lanDiscovery.stop()
        appUpdater.shutdown()
        ioExecutor.shutdownNow()
        super.invalidate()
    }

    private fun emitEvent(name: String, payload: String) {
        if (!reactContext.hasActiveReactInstance()) return
        runCatching {
            reactContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit(name, payload)
        }
    }

    @ReactMethod
    fun addListener(eventName: String) {
        // Required for React Native NativeEventEmitter compatibility.
    }

    @ReactMethod
    fun removeListeners(count: Int) {
        // Required for React Native NativeEventEmitter compatibility.
    }

    @ReactMethod
    fun logBenchmark(tag: String, message: String) {
        Log.i("LMCP_BENCH", "$tag: $message")
    }

    @ReactMethod
    fun getDisplayInfo(promise: Promise) {
        runCatching {
            val activity = reactContext.currentActivity
            val disp = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                activity?.display
            } else {
                null
            }
            val map = Arguments.createMap()
            val mode = disp?.mode
            map.putDouble("refreshRate", mode?.refreshRate?.toDouble() ?: 60.0)
            map.putInt("width", mode?.physicalWidth ?: 0)
            map.putInt("height", mode?.physicalHeight ?: 0)
            val rates = Arguments.createArray()
            if (disp != null && mode != null) {
                disp.supportedModes
                    .filter { it.physicalWidth == mode.physicalWidth && it.physicalHeight == mode.physicalHeight }
                    .map { it.refreshRate.toDouble() }
                    .distinct()
                    .sorted()
                    .forEach { rates.pushDouble(it) }
            }
            map.putArray("supportedRates", rates)
            promise.resolve(map)
        }.onFailure { promise.reject("DISPLAY_ERR", it.message, it) }
    }

    @ReactMethod
    fun getInitialIntentPayload(promise: Promise) {
        val out = synchronized(pendingIntentLock) {
            val filesArr = JSONArray()
            pendingShareFilesJson.let {
                if (it.isNotBlank()) {
                    runCatching {
                        val parsed = JSONArray(it)
                        for (i in 0 until parsed.length()) filesArr.put(parsed.get(i))
                    }
                }
            }
            val payload = JSONObject().apply {
                put("deepLink", pendingDeepLink)
                put("sessionId", pendingSessionId)
                put("shareText", pendingShareText)
                put("shareFiles", filesArr)
            }
            pendingDeepLink = ""
            pendingSessionId = ""
            pendingShareText = ""
            pendingShareFilesJson = ""
            initialIntentConsumed = true
            payload
        }
        promise.resolve(out.toString())
    }

    @ReactMethod
    fun readDualStoreSnapshot(promise: Promise) {
        runCatching {
            val flutterPrefsObj = JSONObject()
            val flutterSp = reactContext.getSharedPreferences(FLUTTER_SHARED_PREFS_XML, Context.MODE_PRIVATE)
            for ((k, v) in flutterSp.all) {
                if (v != null) {
                    flutterPrefsObj.put(k, v.toString())
                }
            }
            val result = JSONObject().apply {
                put("nativeSecureDevicesJson", deviceStore.listDevicesJson())
                put("nativeActiveDeviceJson", deviceStore.getActiveDeviceJson())
                put("flutterPrefs", flutterPrefsObj)
            }
            promise.resolve(result.toString())
        }.onFailure { err ->
            promise.reject("STORE_READ_ERR", err.message, err)
        }
    }

    @ReactMethod
    fun upsertDevice(recordJson: String, setActive: Boolean, preserveExistingMeta: Boolean, promise: Promise) {
        val ok = runCatching {
            val rec = DeviceRecord.fromJson(JSONObject(recordJson)) ?: return@runCatching false
            deviceStore.upsertDevice(
                rec,
                setActive = setActive,
                allowAutoActivate = setActive,
                preserveExistingMeta = preserveExistingMeta,
            )
            true
        }.getOrDefault(false)
        promise.resolve(ok)
    }

    @ReactMethod
    fun selectDevice(deviceId: String, preferredOrigin: String, promise: Promise) {
        val updated = deviceStore.selectDevice(deviceId, preferredOrigin)
        promise.resolve(updated != null)
    }

    @ReactMethod
    fun removeDevice(deviceId: String, promise: Promise) {
        promise.resolve(deviceStore.removeDevice(deviceId))
    }

    @ReactMethod
    fun updateRenewedToken(deviceId: String, renewedToken: String, promise: Promise) {
        promise.resolve(deviceStore.updateRenewedToken(deviceId, renewedToken))
    }

    /**
     * Mirrors only non-sensitive metadata and UI preferences to FlutterSharedPreferences.xml.
     * Plaintext token and peerToken MUST stay exclusively inside Keystore-backed SecureDeviceStore.
     */
    @ReactMethod
    fun syncPreferencesMirror(
        theme: String,
        locale: String,
        sessionView: String,
        notifMode: String,
        devicesJson: String,
        activeDeviceId: String,
        promise: Promise,
    ) {
        runCatching {
            val cleanNotif = if (notifMode == "all" || notifMode == "off") notifMode else "action_only"
            val flutterSp = reactContext.getSharedPreferences(FLUTTER_SHARED_PREFS_XML, Context.MODE_PRIVATE)
            flutterSp.edit().apply {
                putString("flutter.lmcp_flutter_theme_v1", theme)
                putString("flutter.lmcp_flutter_locale_v1", locale)
                putString("flutter.lmcp_flutter_session_view_v1", sessionView)
                putString("flutter.lmcp_flutter_notif_mode_v1", cleanNotif)
                if (devicesJson.isNotBlank()) {
                    putString("flutter.lmcp_flutter_devices_v1", stripSecretsFromDevicesJson(devicesJson))
                }
                if (activeDeviceId.isNotBlank()) {
                    putString("flutter.lmcp_flutter_active_device_v1", activeDeviceId)
                } else {
                    remove("flutter.lmcp_flutter_active_device_v1")
                }
                apply()
            }
            reactContext.getSharedPreferences(LEGACY_NOTIF_PREFS, Context.MODE_PRIVATE)
                .edit()
                .putString(KEY_NOTIFICATION_MODE, cleanNotif)
                .apply()
            promise.resolve(true)
        }.onFailure { promise.resolve(false) }
    }

    @ReactMethod
    fun setRoutePreference(pref: String, promise: Promise) {
        val clean = pref.trim().lowercase()
        val safe = if (clean == "p2p_prefer" || clean == "relay_only") clean else "auto"
        val ok = runCatching {
            reactContext.getSharedPreferences(FLUTTER_SHARED_PREFS_XML, Context.MODE_PRIVATE)
                .edit()
                .putString("flutter.lmcp_rn_route_pref_v1", safe)
                .apply()
            true
        }.getOrDefault(false)
        promise.resolve(ok)
    }

    @ReactMethod
    fun setActiveWorkspaceSession(origin: String, bearerToken: String, peerToken: String, deviceId: String) {
        LmcpWorkspaceHost.setActiveCredentials(origin, bearerToken, peerToken, deviceId)
    }

    @ReactMethod
    fun clearWorkspaceSession() {
        LmcpWorkspaceHost.clearCredentials()
    }

    @ReactMethod
    fun prewarmWorkspace(theme: String, copyJson: String) {
        LmcpWorkspaceHost.prewarm(reactContext.applicationContext, theme, copyJson)
    }

    @ReactMethod
    fun updateWorkspaceContext(contextJson: String) {
        LmcpWorkspaceHost.updateContext(reactContext.applicationContext, contextJson)
    }

    @ReactMethod
    fun startQrScan(promise: Promise) {
        val activity = reactContext.currentActivity
        if (activity == null || pendingQrPromise != null) {
            promise.resolve("")
            return
        }
        pendingQrPromise = promise
        runCatching {
            activity.startActivityForResult(Intent(activity, QrScannerActivity::class.java), REQ_QR_SCAN)
        }.onFailure {
            pendingQrPromise = null
            promise.resolve("")
        }
    }

    @ReactMethod
    fun startLanDiscovery(promise: Promise) {
        lanDiscovery.start()
        promise.resolve(true)
    }

    @ReactMethod
    fun stopLanDiscovery(promise: Promise) {
        lanDiscovery.stop()
        promise.resolve(true)
    }

    @ReactMethod
    fun getLanPeersJson(promise: Promise) {
        promise.resolve(lanDiscovery.getPeersJson())
    }

    @ReactMethod
    fun getStandaloneNodeStatusJson(promise: Promise) {
        val status = runCatching { BridgeService.getStandaloneNodeStatus(reactContext).toString() }.getOrDefault("{}")
        promise.resolve(status)
    }

    @ReactMethod
    fun getAccessibilityStatus(promise: Promise) {
        val raw = runCatching { BridgeService.getAccessibilityStatus(reactContext) }.getOrDefault("")
        promise.resolve(raw)
    }

    @ReactMethod
    fun setStandaloneNodeEnabled(enabled: Boolean, tunnelMode: String, promise: Promise) {
        val ok = runCatching {
            if (enabled) {
                BridgeService.setStandaloneNodePaused(reactContext, false)
                KeepAliveService.start(reactContext, "", startNode = true, tunnelMode = tunnelMode)
            } else {
                BridgeService.stopStandaloneNode(reactContext, true)
                val activeDev = deviceStore.getActiveDevice()
                if (activeDev != null) {
                    val alias = activeDev.alias.trim()
                    val statusText = if (alias.isNotEmpty()) "LocalMCP · $alias" else "LocalMCP"
                    KeepAliveService.start(reactContext, statusText, startNode = false)
                } else {
                    KeepAliveService.stop(reactContext)
                }
            }
            true
        }.getOrDefault(false)
        promise.resolve(ok)
    }

    @ReactMethod
    fun setStandaloneNodePaused(paused: Boolean, promise: Promise) {
        promise.resolve(runCatching { BridgeService.setStandaloneNodePaused(reactContext, paused) }.getOrDefault(false))
    }

    @ReactMethod
    fun setStandaloneNodeTunnelMode(mode: String, promise: Promise) {
        promise.resolve(runCatching { BridgeService.setStandaloneNodeTunnelMode(reactContext, mode) }.getOrDefault(false))
    }

    @ReactMethod
    fun setStandaloneNodePermission(perm: String, promise: Promise) {
        promise.resolve(runCatching { BridgeService.setStandaloneNodePermission(reactContext, perm) }.getOrDefault(false))
    }

    @ReactMethod
    fun setStandaloneNodeSensitiveGuard(enabled: Boolean, promise: Promise) {
        promise.resolve(runCatching { BridgeService.setStandaloneNodeSensitiveGuard(reactContext, enabled) }.getOrDefault(false))
    }

    @ReactMethod
    fun setStandaloneNodeShowOverlay(enabled: Boolean, promise: Promise) {
        promise.resolve(runCatching { BridgeService.setStandaloneNodeShowOverlay(reactContext, enabled) }.getOrDefault(false))
    }

    @ReactMethod
    fun setStandaloneNodePasswordGuard(enabled: Boolean, promise: Promise) {
        promise.resolve(runCatching { BridgeService.setStandaloneNodePasswordGuard(reactContext, enabled) }.getOrDefault(false))
    }

    @ReactMethod
    fun setStandaloneNodeCfConfig(hostname: String, token: String, promise: Promise) {
        promise.resolve(runCatching { BridgeService.setStandaloneNodeCfConfig(reactContext, hostname, token) }.getOrDefault(false))
    }

    @ReactMethod
    fun resetStandaloneNodeCfAuth(promise: Promise) {
        promise.resolve(runCatching { BridgeService.resetStandaloneNodeCfAuth(reactContext) }.getOrDefault(false))
    }

    @ReactMethod
    fun rotateStandaloneNodeSecret(promise: Promise) {
        promise.resolve(runCatching { BridgeService.rotateStandaloneNodeSecret(reactContext) }.getOrDefault(false))
    }

    @ReactMethod
    fun pickAndUploadBotAvatar(
        origin: String,
        bearerToken: String,
        peerToken: String,
        deviceId: String,
        promise: Promise,
    ) {
        val activity = reactContext.currentActivity
        if (activity == null) {
            promise.resolve(JSONObject().put("ok", false).put("error", "NO_ACTIVITY").toString())
            return
        }
        val cleanOrigin = EndpointPolicy.normalizeOrigin(origin)
        if (cleanOrigin.isNullOrEmpty()) {
            promise.resolve(JSONObject().put("ok", false).put("error", "INVALID_ORIGIN").toString())
            return
        }
        val prevAvatarPromise = synchronized(avatarPickLock) {
            val prev = pendingAvatarPromise
            pendingAvatarPromise = promise
            pendingAvatarUploadParams = AvatarUploadParams(cleanOrigin, bearerToken, peerToken, deviceId)
            prev
        }
        prevAvatarPromise?.resolve(JSONObject().put("ok", false).put("code", "CANCELLED").toString())
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "image/*"
        }
        runCatching {
            activity.startActivityForResult(intent, REQ_PICK_AVATAR)
        }.onFailure { err ->
            synchronized(avatarPickLock) {
                if (pendingAvatarPromise === promise) {
                    pendingAvatarPromise = null
                    pendingAvatarUploadParams = null
                }
            }
            promise.resolve(JSONObject().put("ok", false).put("error", err.message ?: "PICK_FAILED").toString())
        }
    }

    @ReactMethod
    fun openSystemSetting(target: String, promise: Promise) {
        val activity = reactContext.currentActivity ?: reactContext.applicationContext
        val key = target.trim().lowercase()
        val intent = when (key) {
            "accessibility" -> Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)
            "battery" -> Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                data = Uri.parse("package:${reactContext.packageName}")
            }
            "notifications" -> Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)
            "storage" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION).apply {
                    data = Uri.parse("package:${reactContext.packageName}")
                }
            } else {
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                    data = Uri.parse("package:${reactContext.packageName}")
                }
            }
            "wireless_adb" -> Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS)
            "shizuku" -> reactContext.packageManager.getLaunchIntentForPackage("moe.shizuku.privileged.api")
                ?: Intent(Intent.ACTION_VIEW, Uri.parse("https://shizuku.rikka.app/"))
            else -> Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                data = Uri.parse("package:${reactContext.packageName}")
            }
        }
        val launched = runCatching {
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            activity.startActivity(intent)
            true
        }.getOrDefault(false)
        if (!launched && key == "battery") {
            val fallbackOk = runCatching {
                activity.startActivity(
                    Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
                true
            }.getOrDefault(false)
            promise.resolve(fallbackOk)
            return
        }
        if (!launched && key == "storage" && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val fallbackOk = runCatching {
                activity.startActivity(
                    Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
                true
            }.getOrDefault(false)
            promise.resolve(fallbackOk)
            return
        }
        promise.resolve(launched)
    }

    @ReactMethod
    fun getAppVersionInfo(promise: Promise) {
        runCatching {
            val pi = reactContext.packageManager.getPackageInfo(reactContext.packageName, 0)
            val channel = runCatching {
                val resId = reactContext.resources.getIdentifier("app_update_channel", "string", reactContext.packageName)
                if (resId != 0) reactContext.getString(resId) else "preview"
            }.getOrDefault("preview")
            val obj = JSONObject().apply {
                put("versionName", pi.versionName ?: "")
                put("versionCode", PackageInfoCompat.getLongVersionCode(pi))
                put("channel", channel)
                put("packageName", reactContext.packageName)
            }
            promise.resolve(obj.toString())
        }.onFailure { promise.resolve("{}") }
    }

    @ReactMethod
    fun getAppUpdateStateJson(promise: Promise) {
        promise.resolve(appUpdater.getStateJson())
    }

    @ReactMethod
    fun setUpdateChannel(channel: String, promise: Promise) {
        promise.resolve(appUpdater.setChannel(channel))
    }

    @ReactMethod
    fun checkForAppUpdate(manual: Boolean, promise: Promise) {
        appUpdater.checkForUpdates(manual)
        promise.resolve(true)
    }

    @ReactMethod
    fun startAppUpdate(promise: Promise) {
        val activity = reactContext.currentActivity
        if (activity != null) {
            appUpdater.startUpdate(activity)
            promise.resolve(true)
        } else {
            promise.resolve(false)
        }
    }

    @ReactMethod
    fun dismissAppUpdate(promise: Promise) {
        appUpdater.dismissCurrentUpdate()
        promise.resolve(true)
    }

    @ReactMethod
    fun showTaskNotification(title: String, body: String, sessionId: String, kind: String) {
        if (isForeground) return
        val mode = reactContext.getSharedPreferences(LEGACY_NOTIF_PREFS, Context.MODE_PRIVATE)
            .getString(KEY_NOTIFICATION_MODE, "action_only")
            ?: "action_only"
        val cleanKind = kind.trim().lowercase()
        val allowed = when (mode) {
            "off" -> false
            "action_only" -> cleanKind in setOf("approval", "ask_user", "error", "permission")
            else -> true
        }
        if (allowed) {
            notificationHelper.showTaskNotification(title, body, sessionId, cleanKind)
        }
    }

    @ReactMethod
    fun copyToClipboard(text: String, promise: Promise) {
        runCatching {
            val cm = reactContext.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            cm?.setPrimaryClip(ClipData.newPlainText("LocalMCP", text))
            promise.resolve(true)
        }.onFailure { promise.resolve(false) }
    }

    @ReactMethod
    fun openExternalUrl(rawUrl: String, promise: Promise) {
        val ok = runCatching {
            val parsed = Uri.parse(rawUrl.trim())
            val scheme = parsed.scheme?.lowercase().orEmpty()
            if (scheme != "http" && scheme != "https") return@runCatching false
            reactContext.startActivity(Intent(Intent.ACTION_VIEW, parsed).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            true
        }.getOrDefault(false)
        promise.resolve(ok)
    }

    @ReactMethod
    fun pickFile(promise: Promise) {
        val activity = reactContext.currentActivity
        if (activity == null || pendingPickPromise != null) {
            promise.resolve(JSONObject().put("ok", false).put("code", "BUSY").toString())
            return
        }
        pendingPickPromise = promise
        runCatching {
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "*/*"
            }
            activity.startActivityForResult(intent, REQ_PICK_FILE)
        }.onFailure {
            pendingPickPromise = null
            promise.resolve(JSONObject().put("ok", false).put("code", "LAUNCH_FAILED").toString())
        }
    }

    @ReactMethod
    fun capturePhoto(promise: Promise) {
        val activity = reactContext.currentActivity
        if (activity == null || pendingCameraPromise != null) {
            promise.resolve(JSONObject().put("ok", false).put("code", "BUSY").toString())
            return
        }
        val probe = Intent(MediaStore.ACTION_IMAGE_CAPTURE)
        if (probe.resolveActivity(activity.packageManager) == null) {
            promise.resolve(JSONObject().put("ok", false).put("code", "NO_CAMERA_APP").toString())
            return
        }
        val granted = ContextCompat.checkSelfPermission(activity, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            pendingCameraPromise = promise
            ActivityCompat.requestPermissions(activity, arrayOf(Manifest.permission.CAMERA), REQ_CAMERA_PERM)
            return
        }
        pendingCameraPromise = promise
        launchCameraIntent(activity)
    }

    private fun launchCameraIntent(activity: Activity) {
        runCatching {
            val camDir = File(reactContext.cacheDir, "camera").apply { mkdirs() }
            pruneStagingCaches(reactContext.cacheDir)
            val outFile = File(camDir, "photo_${System.currentTimeMillis()}.jpg")
            val uri = FileProvider.getUriForFile(reactContext, "${reactContext.packageName}.fileprovider", outFile)
            val intent = Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                putExtra(MediaStore.EXTRA_OUTPUT, uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
            }
            pendingCameraFile = outFile
            activity.startActivityForResult(intent, REQ_CAPTURE_PHOTO)
        }.onFailure {
            val p = pendingCameraPromise
            pendingCameraPromise = null
            pendingCameraFile = null
            p?.resolve(JSONObject().put("ok", false).put("code", "LAUNCH_FAILED").toString())
        }
    }

    private fun onCameraPermissionResult(granted: Boolean) {
        val activity = reactContext.currentActivity
        if (granted && activity != null && pendingCameraPromise != null) {
            launchCameraIntent(activity)
            return
        }
        val p = pendingCameraPromise
        pendingCameraPromise = null
        p?.resolve(JSONObject().put("ok", false).put("code", "PERMISSION_DENIED").toString())
    }

    /**
     * Validates canonical path is strictly inside cacheDir/{picked,camera,shared_intake},
     * enforces 50 MB max size, and uploads raw binary chunks per src/ui/api.js contract.
     */
    @ReactMethod
    fun uploadFileChunked(
        origin: String,
        bearerToken: String,
        peerToken: String,
        deviceId: String,
        filePath: String,
        fileName: String,
        mimeType: String,
        sessionId: String,
        cwd: String,
        promise: Promise,
    ) {
        val normOrigin = EndpointPolicy.normalizeOrigin(origin)
        if (normOrigin == null) {
            promise.resolve(JSONObject().put("ok", false).put("code", "ERR_INVALID_ORIGIN").toString())
            return
        }
        ioExecutor.execute {
            runCatching {
                val allowedRoots = STAGING_SUBDIRS.map { File(reactContext.cacheDir, it).canonicalFile }
                val candidate = File(filePath).canonicalFile
                val inSandbox = allowedRoots.any { root ->
                    val rootPrefix = root.path.trimEnd(File.separatorChar) + File.separatorChar
                    candidate.path.startsWith(rootPrefix)
                }
                if (!inSandbox || !candidate.exists() || !candidate.isFile) {
                    promise.resolve(JSONObject().put("ok", false).put("code", "ERR_FORBIDDEN_PATH").toString())
                    return@execute
                }
                val fileSize = candidate.length()
                if (fileSize <= 0L || fileSize > MAX_UPLOAD_FILE_BYTES) {
                    promise.resolve(JSONObject().put("ok", false).put("code", "ERR_FILE_SIZE").toString())
                    return@execute
                }
                val safeName = sanitizeUploadFilename(fileName.ifBlank { candidate.name })
                val cleanMime = mimeType.trim().ifBlank { "application/octet-stream" }

                val initRes = postJsonSameOrigin(
                    "$normOrigin/api/ui/attachments/upload/init",
                    normOrigin,
                    bearerToken,
                    peerToken,
                    deviceId,
                    JSONObject().apply {
                        put("name", safeName)
                        put("mimeType", cleanMime)
                        put("totalSize", fileSize)
                        if (sessionId.isNotBlank()) put("sessionId", sessionId)
                        if (cwd.isNotBlank()) put("cwd", cwd)
                    }.toString(),
                )
                if (!initRes.first) {
                    promise.resolve(JSONObject().put("ok", false).put("code", "ERR_INIT_FAILED").put("detail", initRes.second.take(240)).toString())
                    return@execute
                }
                val initJson = runCatching { JSONObject(initRes.second) }.getOrNull()
                val uploadId = initJson?.optString("uploadId", "").orEmpty()
                val chunkSize = (initJson?.optInt("chunkSize", 512 * 1024) ?: (512 * 1024))
                    .coerceIn(64 * 1024, 2 * 1024 * 1024)
                if (uploadId.isEmpty()) {
                    promise.resolve(JSONObject().put("ok", false).put("code", "ERR_INIT_NO_ID").toString())
                    return@execute
                }

                var chunkIndex = 0
                var uploadedBytes = 0L
                val buf = ByteArray(chunkSize)
                val encUploadId = URLEncoder.encode(uploadId, StandardCharsets.UTF_8.name())
                FileInputStream(candidate).use { fis ->
                    while (true) {
                        var offset = 0
                        while (offset < chunkSize) {
                            val read = fis.read(buf, offset, chunkSize - offset)
                            if (read <= 0) break
                            offset += read
                        }
                        if (offset <= 0) break
                        val chunkUrl = "$normOrigin/api/ui/attachments/upload/chunk?uploadId=$encUploadId&chunkIndex=$chunkIndex"
                        val chunkOk = postBinaryChunkSameOrigin(
                            targetUrl = chunkUrl,
                            trustedOrigin = normOrigin,
                            bearer = bearerToken,
                            peer = peerToken,
                            devId = deviceId,
                            uploadId = uploadId,
                            chunkIndex = chunkIndex,
                            bytes = buf,
                            length = offset,
                        )
                        if (!chunkOk.first) {
                            promise.resolve(JSONObject().put("ok", false).put("code", "ERR_CHUNK_FAILED").toString())
                            return@execute
                        }
                        uploadedBytes += offset.toLong()
                        val pct = ((uploadedBytes * 100L) / fileSize).toInt().coerceIn(0, 100)
                        emitEvent(
                            "lmcpUploadProgress",
                            JSONObject()
                                .put("filePath", filePath)
                                .put("fileName", safeName)
                                .put("uploadedBytes", uploadedBytes)
                                .put("totalBytes", fileSize)
                                .put("pct", pct)
                                .toString(),
                        )
                        chunkIndex += 1
                    }
                }

                val doneRes = postJsonSameOrigin(
                    "$normOrigin/api/ui/attachments/upload/complete",
                    normOrigin,
                    bearerToken,
                    peerToken,
                    deviceId,
                    JSONObject().apply {
                        put("uploadId", uploadId)
                        if (sessionId.isNotBlank()) put("sessionId", sessionId)
                        if (cwd.isNotBlank()) put("cwd", cwd)
                    }.toString(),
                )
                if (!doneRes.first) {
                    promise.resolve(JSONObject().put("ok", false).put("code", "ERR_COMPLETE_FAILED").toString())
                    return@execute
                }
                promise.resolve(doneRes.second.ifBlank { JSONObject().put("ok", true).toString() })
            }.onFailure {
                promise.resolve(JSONObject().put("ok", false).put("code", "ERR_UPLOAD").toString())
            }
        }
    }

    private fun readBoundedStream(stream: java.io.InputStream?): String {
        if (stream == null) return ""
        val buf = ByteArray(8192)
        val out = ByteArrayOutputStream()
        var total = 0
        stream.use { input ->
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                total += n
                if (total > MAX_RESPONSE_BYTES) break
                out.write(buf, 0, n)
            }
        }
        return String(out.toByteArray(), StandardCharsets.UTF_8)
    }

    private fun postJsonSameOrigin(
        targetUrl: String,
        trustedOrigin: String,
        bearer: String,
        peer: String,
        devId: String,
        jsonBody: String,
    ): Pair<Boolean, String> {
        if (!LmcpWorkspaceHost.isSameOriginExact(targetUrl, trustedOrigin)) {
            return false to ""
        }
        var conn: HttpURLConnection? = null
        return try {
            conn = (URL(targetUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 10_000
                readTimeout = 20_000
                instanceFollowRedirects = false
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                setRequestProperty("X-LocalMCP-Client", "mobile-rn")
                if (bearer.isNotBlank()) setRequestProperty("Authorization", "Bearer $bearer")
                if (peer.isNotBlank()) setRequestProperty("x-peer-token", peer)
                if (devId.isNotBlank()) setRequestProperty("X-LocalMCP-Device", devId)
                BufferedOutputStream(outputStream).use { bos ->
                    bos.write(jsonBody.toByteArray(StandardCharsets.UTF_8))
                    bos.flush()
                }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            (code in 200..299) to readBoundedStream(stream)
        } finally {
            conn?.disconnect()
        }
    }

    private fun postBinaryChunkSameOrigin(
        targetUrl: String,
        trustedOrigin: String,
        bearer: String,
        peer: String,
        devId: String,
        uploadId: String,
        chunkIndex: Int,
        bytes: ByteArray,
        length: Int,
    ): Pair<Boolean, String> {
        if (!LmcpWorkspaceHost.isSameOriginExact(targetUrl, trustedOrigin)) {
            return false to ""
        }
        var conn: HttpURLConnection? = null
        return try {
            conn = (URL(targetUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 10_000
                readTimeout = 30_000
                instanceFollowRedirects = false
                doOutput = true
                setFixedLengthStreamingMode(length)
                setRequestProperty("Content-Type", "application/octet-stream")
                setRequestProperty("Content-Length", length.toString())
                setRequestProperty("x-upload-id", uploadId)
                setRequestProperty("x-chunk-index", chunkIndex.toString())
                setRequestProperty("X-LocalMCP-Client", "mobile-rn")
                if (bearer.isNotBlank()) setRequestProperty("Authorization", "Bearer $bearer")
                if (peer.isNotBlank()) setRequestProperty("x-peer-token", peer)
                if (devId.isNotBlank()) setRequestProperty("X-LocalMCP-Device", devId)
                BufferedOutputStream(outputStream).use { bos ->
                    bos.write(bytes, 0, length)
                    bos.flush()
                }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            (code in 200..299) to readBoundedStream(stream)
        } finally {
            conn?.disconnect()
        }
    }

    /**
     * Downloads with redirects strictly disabled (blocks 3xx header leaks) and sends
     * Authorization / x-peer-token / X-LocalMCP-Device only when exact origin matches.
     */
    @ReactMethod
    fun downloadToDownloads(
        url: String,
        rawName: String,
        token: String,
        peerToken: String,
        deviceId: String,
        trustedOrigin: String,
        promise: Promise,
    ) {
        val cleanUrl = url.trim()
        if (!LmcpWorkspaceHost.isSafeHttpUrlWithConsistentAuthority(cleanUrl)) {
            promise.resolve(false)
            return
        }
        val safeName = sanitizeUploadFilename(rawName.ifBlank { "localmcp_download_${System.currentTimeMillis()}" })
        val allowAuth = LmcpWorkspaceHost.isSameOriginExact(cleanUrl, trustedOrigin)
        ioExecutor.execute {
            var conn: HttpURLConnection? = null
            var pendingMediaUri: Uri? = null
            var legacyTarget: File? = null
            try {
                conn = (URL(cleanUrl).openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 10_000
                    readTimeout = 30_000
                    instanceFollowRedirects = false
                    setRequestProperty("X-LocalMCP-Client", "mobile-rn")
                    if (allowAuth) {
                        if (token.isNotBlank()) setRequestProperty("Authorization", "Bearer $token")
                        if (peerToken.isNotBlank()) setRequestProperty("x-peer-token", peerToken)
                        if (deviceId.isNotBlank()) setRequestProperty("X-LocalMCP-Device", deviceId)
                    }
                }
                val code = conn.responseCode
                if (code !in 200..299) {
                    promise.resolve(false)
                    return@execute
                }
                val contentType = conn.contentType?.substringBefore(';')?.trim().orEmpty()
                    .ifBlank { "application/octet-stream" }
                val buf = ByteArray(16 * 1024)
                var total = 0L

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val resolver = reactContext.contentResolver
                    val values = ContentValues().apply {
                        put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                        put(MediaStore.Downloads.MIME_TYPE, contentType)
                        put(MediaStore.Downloads.IS_PENDING, 1)
                    }
                    val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                        ?: run {
                            promise.resolve(false)
                            return@execute
                        }
                    pendingMediaUri = uri
                    val out = resolver.openOutputStream(uri)
                        ?: run {
                            resolver.delete(uri, null, null)
                            pendingMediaUri = null
                            promise.resolve(false)
                            return@execute
                        }
                    out.use { output ->
                        conn.inputStream.use { input ->
                            while (true) {
                                val n = input.read(buf)
                                if (n <= 0) break
                                total += n
                                if (total > MAX_DOWNLOAD_BYTES) {
                                    throw IllegalStateException("ERR_DOWNLOAD_SIZE")
                                }
                                output.write(buf, 0, n)
                            }
                            output.flush()
                        }
                    }
                    val doneVals = ContentValues().apply {
                        put(MediaStore.Downloads.IS_PENDING, 0)
                    }
                    resolver.update(uri, doneVals, null, null)
                    pendingMediaUri = null
                } else {
                    @Suppress("DEPRECATION")
                    val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
                    if (!dir.exists()) dir.mkdirs()
                    val dst = File(dir, safeName)
                    legacyTarget = dst
                    FileOutputStream(dst).use { output ->
                        conn.inputStream.use { input ->
                            while (true) {
                                val n = input.read(buf)
                                if (n <= 0) break
                                total += n
                                if (total > MAX_DOWNLOAD_BYTES) {
                                    throw IllegalStateException("ERR_DOWNLOAD_SIZE")
                                }
                                output.write(buf, 0, n)
                            }
                            output.flush()
                        }
                    }
                    legacyTarget = null
                }
                promise.resolve(true)
            } catch (_: Exception) {
                pendingMediaUri?.let { uri ->
                    runCatching { reactContext.contentResolver.delete(uri, null, null) }
                }
                legacyTarget?.let { f ->
                    runCatching { f.delete() }
                }
                promise.resolve(false)
            } finally {
                conn?.disconnect()
            }
        }
    }

    override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
        when (requestCode) {
            REQ_QR_SCAN -> {
                val p = pendingQrPromise
                pendingQrPromise = null
                val raw = if (resultCode == Activity.RESULT_OK) {
                    data?.getStringExtra(QrScannerActivity.EXTRA_QR_RESULT)?.trim().orEmpty()
                } else {
                    ""
                }
                p?.resolve(raw)
            }
            REQ_CAPTURE_PHOTO -> {
                val p = pendingCameraPromise
                val f = pendingCameraFile
                pendingCameraPromise = null
                pendingCameraFile = null
                if (resultCode == Activity.RESULT_OK && f != null && f.exists() && f.length() in 1..MAX_UPLOAD_FILE_BYTES) {
                    p?.resolve(
                        JSONObject()
                            .put("ok", true)
                            .put("path", f.absolutePath)
                            .put("name", f.name)
                            .put("mime", "image/jpeg")
                            .put("size", f.length())
                            .toString(),
                    )
                } else {
                    runCatching { f?.delete() }
                    p?.resolve(JSONObject().put("ok", false).put("code", "CANCELLED").toString())
                }
            }
            REQ_PICK_FILE -> {
                val p = pendingPickPromise
                pendingPickPromise = null
                val uri = if (resultCode == Activity.RESULT_OK) data?.data else null
                if (uri == null || p == null) {
                    p?.resolve(JSONObject().put("ok", false).put("code", "CANCELLED").toString())
                    return
                }
                ioExecutor.execute {
                    val res = copyUriToCache(reactContext.applicationContext, uri, "picked")
                    p.resolve(res.toString())
                }
            }
            REQ_PICK_AVATAR -> {
                val (p, params) = synchronized(avatarPickLock) {
                    val pair = pendingAvatarPromise to pendingAvatarUploadParams
                    pendingAvatarPromise = null
                    pendingAvatarUploadParams = null
                    pair
                }
                val uri = if (resultCode == Activity.RESULT_OK) data?.data else null
                if (uri == null || p == null || params == null) {
                    p?.resolve(JSONObject().put("ok", false).put("code", "CANCELLED").toString())
                    return
                }
                ioExecutor.execute {
                    val uploadRes = encodeAndUploadAvatar(reactContext.applicationContext, uri, params)
                    p.resolve(uploadRes.toString())
                }
            }
        }
    }

    private fun encodeAndUploadAvatar(ctx: Context, uri: Uri, params: AvatarUploadParams): JSONObject {
        var decoded: android.graphics.Bitmap? = null
        var cropped: android.graphics.Bitmap? = null
        var scaled: android.graphics.Bitmap? = null
        return try {
            val bytes = ctx.contentResolver.openInputStream(uri)?.use { input ->
                val out = ByteArrayOutputStream()
                val buf = ByteArray(16 * 1024)
                var total = 0
                while (true) {
                    val read = input.read(buf)
                    if (read <= 0) break
                    total += read
                    if (total > 12 * 1024 * 1024) throw IllegalStateException("AVATAR_SOURCE_TOO_LARGE")
                    out.write(buf, 0, read)
                }
                out.toByteArray()
            } ?: return JSONObject().put("ok", false).put("error", "READ_FAILED")
            val boundsOpts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, boundsOpts)
            if (boundsOpts.outWidth <= 0 || boundsOpts.outHeight <= 0) {
                return JSONObject().put("ok", false).put("error", "INVALID_IMAGE")
            }
            var sampleSize = 1
            while ((boundsOpts.outWidth / (sampleSize * 2)) >= 512 && (boundsOpts.outHeight / (sampleSize * 2)) >= 512) {
                sampleSize *= 2
            }
            val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sampleSize }
            decoded = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, decodeOpts)
                ?: return JSONObject().put("ok", false).put("error", "INVALID_IMAGE")
            val maxDim = 256
            val side = minOf(decoded.width, decoded.height).coerceAtLeast(1)
            val cropX = ((decoded.width - side) / 2).coerceAtLeast(0)
            val cropY = ((decoded.height - side) / 2).coerceAtLeast(0)
            cropped = Bitmap.createBitmap(decoded, cropX, cropY, side, side)
            scaled = if (side > maxDim) {
                Bitmap.createScaledBitmap(cropped, maxDim, maxDim, true)
            } else {
                cropped
            }
            val jpegOut = ByteArrayOutputStream()
            scaled.compress(Bitmap.CompressFormat.PNG, 92, jpegOut)
            var encoded = jpegOut.toByteArray()
            var mime = "image/png"
            if (encoded.size > 480 * 1024) {
                jpegOut.reset()
                scaled.compress(Bitmap.CompressFormat.JPEG, 86, jpegOut)
                encoded = jpegOut.toByteArray()
                mime = "image/jpeg"
            }
            val b64 = Base64.encodeToString(encoded, Base64.NO_WRAP)
            val body = JSONObject().put("dataBase64", b64).put("mimeType", mime).toString()
            val endpoint = "${params.origin}/api/ui/bots/avatar-upload"
            val (ok, respText) = postJsonSameOrigin(endpoint, params.origin, params.bearerToken, params.peerToken, params.deviceId, body)
            val resp = runCatching { JSONObject(respText) }.getOrNull()
            if (ok && resp?.optBoolean("ok", false) == true) {
                JSONObject().put("ok", true).put("url", resp.optString("url", "")).put("mimeType", resp.optString("mimeType", mime))
            } else {
                JSONObject().put("ok", false).put("error", resp?.optString("error", "UPLOAD_FAILED") ?: "UPLOAD_FAILED")
            }
        } catch (err: Throwable) {
            JSONObject().put("ok", false).put("error", err.message ?: "UPLOAD_FAILED")
        } finally {
            if (scaled != null && scaled !== cropped && !scaled.isRecycled) scaled.recycle()
            if (cropped != null && cropped !== decoded && !cropped.isRecycled) cropped.recycle()
            if (decoded != null && !decoded.isRecycled) decoded.recycle()
        }
    }

    override fun onNewIntent(intent: Intent) {
        // Handled solely by MainActivity.onNewIntent to prevent duplicate warm-launch delivery.
    }

    companion object {
        private const val FLUTTER_SHARED_PREFS_XML = "FlutterSharedPreferences"
        private const val LEGACY_NOTIF_PREFS = "localmcp_flutter_prefs"
        private const val KEY_NOTIFICATION_MODE = "notification_mode"
        private const val REQ_QR_SCAN = 4201
        private const val REQ_CAPTURE_PHOTO = 4202
        private const val REQ_PICK_FILE = 4203
        private const val REQ_CAMERA_PERM = 4204
        private const val REQ_PICK_AVATAR = 4205
        private const val MAX_SHARE_FILES = 10
        private const val MAX_UPLOAD_FILE_BYTES = 50L * 1024L * 1024L
        private const val MAX_DOWNLOAD_BYTES = 250L * 1024L * 1024L
        private const val MAX_STAGING_TOTAL_BYTES = 120L * 1024L * 1024L
        private const val MAX_RESPONSE_BYTES = 4 * 1024 * 1024
        private val STAGING_SUBDIRS = listOf("picked", "camera", "shared_intake")

        private val shareExecutor = Executors.newSingleThreadExecutor()
        private val pendingIntentLock = Any()

        @Volatile
        private var activeModuleRef: LmcpNativeModule? = null
        @Volatile
        private var restoredCameraPath: String = ""
        @Volatile
        private var isForeground: Boolean = true
        @Volatile
        private var pendingDeepLink: String = ""
        @Volatile
        private var pendingSessionId: String = ""
        @Volatile
        private var pendingShareText: String = ""
        @Volatile
        private var pendingShareFilesJson: String = ""
        @Volatile
        private var initialIntentConsumed: Boolean = false

        fun getPendingCameraPath(): String = activeModuleRef?.pendingCameraFile?.absolutePath.orEmpty()

        fun restorePendingCameraPath(path: String) {
            restoredCameraPath = path.trim()
        }

        fun handlePermissionResult(requestCode: Int, grantResults: IntArray): Boolean {
            if (requestCode == REQ_CAMERA_PERM) {
                val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
                activeModuleRef?.onCameraPermissionResult(granted)
                return true
            }
            return false
        }

        private fun sanitizeUploadFilename(raw: String): String {
            val cleaned = raw
                .replace(Regex("[\\x00-\\x1f\\x7f\\\\/:*?\"<>|]+"), "_")
                .replace("..", "_")
                .trim()
                .trim('.')
            val fallback = if (cleaned.isEmpty()) "upload_${System.currentTimeMillis()}" else cleaned
            return if (fallback.length > 120) fallback.take(120) else fallback
        }

        private fun stripSecretsFromDevicesJson(rawJson: String): String {
            return runCatching {
                val arr = JSONArray(rawJson)
                val safeArr = JSONArray()
                for (i in 0 until arr.length()) {
                    val item = arr.optJSONObject(i) ?: continue
                    val copy = JSONObject(item.toString())
                    copy.remove("token")
                    copy.remove("peerToken")
                    safeArr.put(copy)
                }
                safeArr.toString()
            }.getOrDefault("[]")
        }

        private fun pruneStagingCaches(cacheDir: File) {
            runCatching {
                val cutoff = System.currentTimeMillis() - 24L * 60L * 60L * 1000L
                val allFiles = mutableListOf<File>()
                for (sub in STAGING_SUBDIRS) {
                    val dir = File(cacheDir, sub)
                    if (!dir.exists()) continue
                    dir.listFiles()?.filter { it.isFile }?.forEach { allFiles.add(it) }
                }
                allFiles.sortByDescending { it.lastModified() }
                var totalBytes = 0L
                allFiles.forEachIndexed { idx, file ->
                    val tooOld = file.lastModified() < cutoff
                    val tooMany = idx >= 30
                    val overCap = totalBytes + file.length() > MAX_STAGING_TOTAL_BYTES
                    if (tooOld || tooMany || overCap) {
                        runCatching { file.delete() }
                    } else {
                        totalBytes += file.length()
                    }
                }
            }
        }

        private fun copyUriToCache(appContext: Context, uri: Uri, subdir: String): JSONObject {
            return runCatching {
                pruneStagingCaches(appContext.cacheDir)
                val resolver = appContext.contentResolver
                var name = "upload_${System.currentTimeMillis()}"
                resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                    if (c.moveToFirst()) {
                        val n = c.getString(0)
                        if (!n.isNullOrBlank()) name = n
                    }
                }
                val safeName = sanitizeUploadFilename(name)
                val dir = File(appContext.cacheDir, subdir).apply { mkdirs() }
                val dst = File(dir, "${System.currentTimeMillis()}_$safeName")
                var written = 0L
                val buf = ByteArray(16 * 1024)
                resolver.openInputStream(uri)?.use { input ->
                    FileOutputStream(dst).use { output ->
                        while (true) {
                            val n = input.read(buf)
                            if (n <= 0) break
                            written += n
                            if (written > MAX_UPLOAD_FILE_BYTES) {
                                output.close()
                                runCatching { dst.delete() }
                                return JSONObject().put("ok", false).put("code", "ERR_FILE_SIZE")
                            }
                            output.write(buf, 0, n)
                        }
                    }
                } ?: return JSONObject().put("ok", false).put("code", "ERR_READ")
                val mime = resolver.getType(uri) ?: "application/octet-stream"
                JSONObject()
                    .put("ok", true)
                    .put("path", dst.absolutePath)
                    .put("name", safeName)
                    .put("mime", mime)
                    .put("size", written)
            }.getOrElse {
                JSONObject().put("ok", false).put("code", "ERR_READ")
            }
        }

        fun captureLaunchIntent(appContext: Context, intent: Intent?, deliverLive: Boolean) {
            if (intent == null) return
            if (!deliverLive) {
                synchronized(pendingIntentLock) {
                    initialIntentConsumed = false
                }
            }
            val link = intent.dataString?.trim().orEmpty()
            val sid = intent.getStringExtra(MainActivity.EXTRA_SESSION_ID)?.trim().orEmpty()
            val mod = activeModuleRef
            if (link.isNotEmpty()) {
                if (deliverLive && mod != null) mod.emitEvent("lmcpDeepLink", link)
                else synchronized(pendingIntentLock) { pendingDeepLink = link }
            }
            if (sid.isNotEmpty()) {
                if (deliverLive && mod != null) mod.emitEvent("lmcpNotificationSessionTap", sid)
                else synchronized(pendingIntentLock) { pendingSessionId = sid }
            }
            val action = intent.action ?: return
            if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return
            val sharedText = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()?.trim().orEmpty()
            val uris = mutableListOf<Uri>()
            @Suppress("DEPRECATION")
            if (action == Intent.ACTION_SEND) {
                val single = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    intent.getParcelableExtra(Intent.EXTRA_STREAM)
                }
                if (single != null) uris.add(single)
            } else {
                val list = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
                }
                if (list != null) uris.addAll(list.take(MAX_SHARE_FILES))
            }
            if (sharedText.isEmpty() && uris.isEmpty()) return
            if (uris.isEmpty()) {
                if (deliverLive && mod != null) {
                    mod.emitEvent("lmcpShareIntake", JSONObject().put("text", sharedText).put("files", JSONArray()).toString())
                } else {
                    synchronized(pendingIntentLock) { pendingShareText = sharedText }
                }
                return
            }
            shareExecutor.execute {
                val filesArr = JSONArray()
                var totalBytes = 0L
                for (u in uris) {
                    val res = copyUriToCache(appContext, u, "shared_intake")
                    if (!res.optBoolean("ok", false)) continue
                    val sz = res.optLong("size", 0L)
                    if (totalBytes + sz > MAX_STAGING_TOTAL_BYTES) {
                        val orphanPath = res.optString("path", "")
                        if (orphanPath.isNotEmpty()) {
                            runCatching { File(orphanPath).delete() }
                        }
                        break
                    }
                    totalBytes += sz
                    filesArr.put(res)
                }
                val payload = JSONObject().put("text", sharedText).put("files", filesArr).toString()
                val emitTarget = synchronized(pendingIntentLock) {
                    val curMod = activeModuleRef
                    if ((deliverLive || initialIntentConsumed) && curMod != null) {
                        curMod
                    } else {
                        pendingShareText = sharedText
                        pendingShareFilesJson = filesArr.toString()
                        null
                    }
                }
                emitTarget?.emitEvent("lmcpShareIntake", payload)
            }
        }

        fun onHostActivityResumed(activity: Activity) {
            isForeground = true
            activeModuleRef?.appUpdater?.onActivityResumed(activity)
        }

        fun onHostActivityPaused() {
            isForeground = false
        }

        fun onHostActivityDestroyed() {
            isForeground = false
        }
    }
}
