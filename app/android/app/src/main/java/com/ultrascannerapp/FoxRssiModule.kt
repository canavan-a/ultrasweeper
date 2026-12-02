package com.ultrascannerapp

import android.Manifest
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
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
    private var adapterRef: BluetoothAdapter? = null

    /** discovery mode (empty target): address → when we last reported it */
    private val seenAt = HashMap<String, Long>()

    /**
     * Classic-radio discovery (discovery mode only): the BLE scanner alone
     * never sees classic-only devices (many speakers/headsets), so we also
     * run BluetoothAdapter.startDiscovery() and report ACTION_FOUND results,
     * and seed paired devices so the picker shows them without waiting.
     */
    private var classicRx: BroadcastReceiver? = null

    /** classic discovery should keep itself running while discovery mode is on */
    @Volatile private var classicActive = false

    // what the discovery radios are actually doing, for the picker's status
    // line (and for us, when a phone reports a list that makes no sense):
    // results per half, when BLE last produced anything, last scan error.
    @Volatile private var bleResults = 0L
    @Volatile private var classicResults = 0L
    @Volatile private var lastBleAt = 0L
    @Volatile private var scanFailCode = 0

    /** kept so the BLE scan can be re-armed if classic discovery kills it */
    private var scanSettings: ScanSettings? = null
    private val mainHandler = Handler(Looper.getMainLooper())

    /**
     * start(target): track one device (name substring or MAC) and emit
     * FoxSample; start("") : discovery mode — every advertisement is
     * reported once per address (re-reported after a few seconds) as a
     * FoxSeen event, so the app can offer a picker of devices this
     * phone's radio can actually hear. Discovery also drives a classic
     * Bluetooth discovery (plus an instant seed of paired devices), so the
     * picker shows any Bluetooth device the phone can detect, not only
     * BLE advertisers.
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
        bleResults = 0L
        classicResults = 0L
        lastBleAt = 0L
        scanFailCode = 0
        val cb = object : ScanCallback() {
            override fun onScanResult(type: Int, result: ScanResult) {
                noteBle()
                if (discovery) emitSeen(result)
                else if (matches(result, needle, targetUpper)) emitSample(result)
            }

            override fun onBatchScanResults(scanningEvents: List<ScanResult>) {
                if (scanningEvents.isNotEmpty()) noteBle()
                for (result in scanningEvents) {
                    if (discovery) emitSeen(result)
                    else if (matches(result, needle, targetUpper)) emitSample(result)
                }
            }

            override fun onScanFailed(errorCode: Int) {
                stopScan()
                scanFailCode = errorCode
                emitStatus("scan-failed", errorCode)
            }
        }
        val settings = ScanSettings.Builder()
            .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
            .setMatchMode(ScanSettings.MATCH_MODE_AGGRESSIVE)
            .build()
        try {
            leScanner.startScan(null, settings, cb)
        } catch (_: SecurityException) {
            promise.reject("no-permission", "Nearby devices permission not granted")
            return
        }
        scanner = leScanner
        callback = cb
        scanSettings = settings
        adapterRef = adapter
        if (discovery) startClassicDiscovery(adapter)
        promise.resolve(null)
    }

    private fun noteBle() {
        bleResults++
        lastBleAt = System.currentTimeMillis()
    }

    @ReactMethod
    fun stop(promise: Promise) {
        stopScan()
        promise.resolve(null)
    }

    /**
     * Paired devices as [{address, name}]: readable with no scan and no
     * scheduling worries, so the picker can seed itself even on stacks that
     * refuse classic discovery while the BLE scan is running.
     */
    @ReactMethod
    fun getBonded(promise: Promise) {
        val arr = Arguments.createArray()
        val adapter = adapterRef
            ?: (reactCtx.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter
        runCatching {
            for (d in adapter?.bondedDevices ?: emptySet()) {
                val m = Arguments.createMap()
                m.putString("address", d.address)
                m.putString("name", runCatching { d.name ?: "" }.getOrDefault(""))
                arr.pushMap(m)
            }
        }
        promise.resolve(arr)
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
        val address = runCatching { result.device?.address ?: "" }.getOrDefault("")
        if (address.isEmpty()) return
        emitSeenAddress(address, displayName(result), result.rssi)
    }

    /** Shared emitter for BLE and classic discovery reports (throttled/address). */
    private fun emitSeenAddress(address: String, name: String, rssi: Int) {
        if (!reactCtx.hasActiveReactInstance()) return
        val now = System.currentTimeMillis()
        val last = seenAt[address]
        if (last != null && now - last < SEEN_REPORT_MS) return
        if (seenAt.size > SEEN_MAX) seenAt.clear()
        seenAt[address] = now

        val m = Arguments.createMap()
        m.putString("address", address)
        m.putString("name", name)
        m.putInt("rssi", rssi)
        m.putDouble("t", now.toDouble())
        reactCtx
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("FoxSeen", m)
    }

    /**
     * Classic-radio half of discovery mode. Paired devices are reported at
     * once (names without any scan needed; -100 dBm marks "known, not
     * currently heard"); startDiscovery() then streams every discoverable
     * classic device with its real RSSI. Best-effort: some stacks refuse to
     * run classic discovery beside an active BLE scan (ERROR_BUSY) or tear
     * one down when the other starts — the BLE half is the part the fox
     * hunt itself needs, so a classic failure is ignored silently.
     */
    private fun startClassicDiscovery(adapter: BluetoothAdapter) {
        classicActive = true
        runCatching {
            for (d in adapter.bondedDevices) {
                emitSeenAddress(d.address, runCatching { d.name ?: "" }.getOrDefault(""), BONDED_RSSI)
            }
        }
        if (classicRx == null) {
            val rx = object : BroadcastReceiver() {
                override fun onReceive(context: Context, intent: Intent) {
                    when (intent.action) {
                        BluetoothDevice.ACTION_FOUND -> {
                            val d = intent.getParcelableExtra<BluetoothDevice>(BluetoothDevice.EXTRA_DEVICE) ?: return
                            val rssi = intent.getShortExtra(BluetoothDevice.EXTRA_RSSI, Short.MIN_VALUE)
                            classicResults++
                            emitSeenAddress(
                                d.address,
                                runCatching { d.name ?: "" }.getOrDefault(""),
                                if (rssi == Short.MIN_VALUE) BONDED_RSSI else rssi.toInt(),
                            )
                        }
                        // Classic discovery runs ~12s at a time, and on many
                        // stacks it silently KILLS the BLE scan while it runs.
                        // So when a burst ends: re-arm the BLE scan first (its
                        // callbacks just stop arriving otherwise, with no
                        // onScanFailed), then take the next classic burst after
                        // a gap in which the BLE half keeps the picker fed.
                        BluetoothAdapter.ACTION_DISCOVERY_FINISHED -> if (classicActive && callback != null) {
                            rearmBle()
                            mainHandler.postDelayed({ tryStartClassic(adapter) }, CLASSIC_GAP_MS)
                        }
                    }
                }
            }
            classicRx = rx
            val filter = IntentFilter().apply {
                addAction(BluetoothDevice.ACTION_FOUND)
                addAction(BluetoothAdapter.ACTION_DISCOVERY_FINISHED)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                reactCtx.registerReceiver(rx, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                reactCtx.registerReceiver(rx, filter)
            }
        }
        runCatching { if (!adapter.isDiscovering) adapter.startDiscovery() }
    }

    /** start another classic burst if discovery mode is still on. */
    private fun tryStartClassic(adapter: BluetoothAdapter) {
        if (!classicActive || callback == null) return
        runCatching { if (!adapter.isDiscovering) adapter.startDiscovery() }
    }

    /**
     * Re-arm the BLE scan without disturbing the JS session: classic
     * discovery commonly halts it silently (no onScanFailed), and the
     * picker's BLE half goes dead without this. stop-then-start with the
     * same callback avoids ERROR_ALREADY_STARTED.
     */
    private fun rearmBle() {
        val sc = scanner ?: return
        val cb = callback ?: return
        val st = scanSettings ?: return
        runCatching { sc.stopScan(cb) }
        runCatching { sc.startScan(null, st, cb) }
    }

    /** Live radio state for the picker's status line. */
    @ReactMethod
    fun getStats(promise: Promise) {
        val m = Arguments.createMap()
        // which build + which phone: "the list is wrong" reports become
        // attributable, and the app can report to apk.lunargen.net/fox-diag
        m.putString("appVersion", appVersion())
        m.putString("model", "${Build.MANUFACTURER} ${Build.MODEL}")
        m.putString("osRelease", Build.VERSION.RELEASE)
        m.putBoolean("bleScan", callback != null)
        m.putBoolean("classic", adapterRef?.isDiscovering == true)
        m.putDouble("bleResults", bleResults.toDouble())
        m.putDouble("classicResults", classicResults.toDouble())
        m.putDouble("bleSilenceMs", if (lastBleAt == 0L) -1.0 else (System.currentTimeMillis() - lastBleAt).toDouble())
        m.putInt("scanFailCode", scanFailCode)
        promise.resolve(m)
    }

    private fun appVersion(): String = try {
        val pi = reactCtx.packageManager.getPackageInfo(reactCtx.packageName, 0)
        "${pi.versionName} (${pi.longVersionCode})"
    } catch (_: Exception) {
        "?"
    }

    private fun stopClassicDiscovery() {
        classicActive = false
        mainHandler.removeCallbacksAndMessages(null)
        classicRx?.let { runCatching { reactCtx.unregisterReceiver(it) } }
        classicRx = null
        runCatching { adapterRef?.takeIf { it.isDiscovering }?.cancelDiscovery() }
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
        stopClassicDiscovery()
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

        /** rssi for paired-but-not-currently-heard devices (picker draws it cold) */
        const val BONDED_RSSI = -100

        /** BLE keeps the picker fed this long between classic bursts */
        const val CLASSIC_GAP_MS = 15_000L

        /** ASCII runs long enough to be a name ("FS-4FC6F", "Ring…") */
        val ASCII_TOKEN = Regex("[A-Za-z0-9][A-Za-z0-9_-]{3,}")
    }
}
