package com.ultrascannerapp

import android.Manifest
import android.bluetooth.BluetoothManager
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.nio.charset.StandardCharsets

/**
 * Fox hunt radio (JS half: src/fox.ts, screen: src/screens/FoxScreen.tsx).
 *
 * Keeps the phone's own BLE scanner running and reports every advertisement
 * of ONE target device with its real RSSI in dBm. The phone is the only
 * calibrated receiver in this system — the nRF24 rig's PWR register is an
 * RPD bit (PROTOCOL.md), so hot/cold work needs the phone's radio. This
 * screen never touches the rig.
 *
 * The target is a name substring or a full MAC, matched in the callback and
 * not with a ScanFilter: the devices worth fox-hunting (Flock "FS-xxxx"
 * beacons) rotate their addresses, and their names ride in the payload,
 * exactly like the hunt pipeline relies on. Matching also falls back to the
 * raw advertisement bytes, so the name counts wherever the stack put it.
 *
 * One scan at a time. It is torn down on stop, on a re-start, and when the
 * React instance goes away, so a forgotten fox hunt cannot hold the radio
 * for the rest of the day.
 */
class FoxRssiModule(private val reactCtx: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactCtx) {

    override fun getName(): String = "FoxRssi"

    private var scanner: android.bluetooth.le.BluetoothLeScanner? = null
    private var callback: ScanCallback? = null

    /** discovery mode (empty target): address → when we last reported it */
    private val seenAt = HashMap<String, Long>()

    /**
     * start(target): track one device (name substring or MAC) and emit
     * FoxSample; start("") : discovery mode — every advertisement is
     * reported once per address (re-reported after a few seconds) as a
     * FoxSeen event, so the app can offer a picker of devices this
     * phone's radio can actually hear.
     */
    @ReactMethod
    fun start(target: String, promise: Promise) {
        val needle = target.trim().lowercase()
        val manager = reactCtx.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
        val adapter = manager?.adapter
        if (adapter == null || !adapter.isEnabled) {
            promise.reject("no-bluetooth", "Bluetooth is off or this phone has no BLE")
            return
        }
        if (!haveNearbyPermissions()) {
            promise.reject("no-permission", "grant the Nearby devices permission first")
            return
        }
        val leScanner = adapter.bluetoothLeScanner
        if (leScanner == null) {
            promise.reject("no-bluetooth", "BLE scanner unavailable")
            return
        }
        stopScan()

        val targetUpper = target.trim().uppercase()
        val discovery = needle.isEmpty()
        seenAt.clear()
        val cb = object : ScanCallback() {
            override fun onScanResult(type: Int, result: ScanResult) {
                if (discovery) emitSeen(result)
                else if (matches(result, needle, targetUpper)) emitSample(result)
            }

            override fun onBatchScanResults(scanningEvents: List<ScanResult>) {
                for (result in scanningEvents) {
                    if (discovery) emitSeen(result)
                    else if (matches(result, needle, targetUpper)) emitSample(result)
                }
            }

            override fun onScanFailed(errorCode: Int) {
                stopScan()
                emitStatus("scan-failed", errorCode)
            }
        }
        try {
            leScanner.startScan(
                null,
                ScanSettings.Builder()
                    .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
                    .setMatchMode(ScanSettings.MATCH_MODE_AGGRESSIVE)
                    .build(),
                cb,
            )
        } catch (_: SecurityException) {
            promise.reject("no-permission", "Nearby devices permission not granted")
            return
        }
        scanner = leScanner
        callback = cb
        promise.resolve(null)
    }

    @ReactMethod
    fun stop(promise: Promise) {
        stopScan()
        promise.resolve(null)
    }

    /** Address exactly, or the needle inside the advertised name / payload. */
    private fun matches(result: ScanResult, needle: String, targetUpper: String): Boolean {
        try {
            if (result.device?.address?.equals(targetUpper, ignoreCase = true) == true) return true
        } catch (_: SecurityException) {
            // no BLUETOOTH_CONNECT: the address is hidden, name matching still works
        }
        val record = result.scanRecord ?: return false
        val name = record.deviceName?.lowercase()
        if (name != null && name.contains(needle)) return true
        // Names the stack did not parse (or a corrupted capture): the ASCII
        // is still in the raw bytes, which is how the hunt pipeline finds them.
        val bytes = record.bytes ?: return false
        return String(bytes, StandardCharsets.ISO_8859_1).lowercase().contains(needle)
    }

    private fun emitSample(result: ScanResult) {
        if (!reactCtx.hasActiveReactInstance()) return
        val m = Arguments.createMap()
        m.putString("address", runCatching { result.device?.address ?: "" }.getOrDefault(""))
        m.putString("name", result.scanRecord?.deviceName ?: "")
        m.putInt("rssi", result.rssi)
        m.putDouble("t", System.currentTimeMillis().toDouble())
        reactCtx
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("FoxSample", m)
    }

    /**
     * Discovery report: one event per address, re-reported every few
     * seconds. LOW_LATENCY scans hear hundreds of advertisers per second —
     * without this throttle the bridge would drown the JS side.
     */
    private fun emitSeen(result: ScanResult) {
        if (!reactCtx.hasActiveReactInstance()) return
        val address = runCatching { result.device?.address ?: "" }.getOrDefault("")
        if (address.isEmpty()) return
        val now = System.currentTimeMillis()
        val last = seenAt[address]
        if (last != null && now - last < SEEN_REPORT_MS) return
        if (seenAt.size > SEEN_MAX) seenAt.clear()
        seenAt[address] = now

        val m = Arguments.createMap()
        m.putString("address", address)
        m.putString("name", displayName(result))
        m.putInt("rssi", result.rssi)
        m.putDouble("t", now.toDouble())
        reactCtx
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("FoxSeen", m)
    }

    /** Parsed name, else the longest ASCII token in the payload. */
    private fun displayName(result: ScanResult): String {
        result.scanRecord?.deviceName?.takeIf { it.isNotBlank() }?.let { return it }
        val bytes = result.scanRecord?.bytes ?: return ""
        var best = ""
        for (m in ASCII_TOKEN.findAll(String(bytes, StandardCharsets.ISO_8859_1))) {
            if (m.value.length > best.length) best = m.value
        }
        return best
    }

    private fun emitStatus(event: String, code: Int) {
        if (!reactCtx.hasActiveReactInstance()) return
        val m = Arguments.createMap()
        m.putString("event", event)
        m.putInt("code", code)
        reactCtx
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("FoxStatus", m)
    }

    private fun haveNearbyPermissions(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            // Pre-12 BLE rides on the location permission, which hunts hold.
            return true
        }
        for (p in arrayOf(Manifest.permission.BLUETOOTH_CONNECT, Manifest.permission.BLUETOOTH_SCAN)) {
            if (reactCtx.checkSelfPermission(p) != PackageManager.PERMISSION_GRANTED) return false
        }
        return true
    }

    private fun stopScan() {
        val cb = callback ?: return
        callback = null
        try {
            scanner?.stopScan(cb)
        } catch (_: SecurityException) {
            // permission vanished mid-scan; the stack tears the scan down anyway
        }
        scanner = null
        seenAt.clear()
    }

    // Needed for NativeEventEmitter on the JS side.
    @ReactMethod fun addListener(@Suppress("UNUSED_PARAMETER") eventName: String) {}

    @ReactMethod fun removeListeners(@Suppress("UNUSED_PARAMETER") count: Double) {}

    @Suppress("OVERRIDE_DEPRECATION")
    override fun onCatalystInstanceDestroy() {
        stopScan()
        super.onCatalystInstanceDestroy()
    }

    private companion object {
        /** re-report an already-seen address no more often than this */
        const val SEEN_REPORT_MS = 4_000L
        const val SEEN_MAX = 400

        /** ASCII runs long enough to be a name ("FS-4FC6F", "Ring…") */
        val ASCII_TOKEN = Regex("[A-Za-z0-9][A-Za-z0-9_-]{3,}")
    }
}
