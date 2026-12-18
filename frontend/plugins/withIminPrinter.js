const {
  withDangerousMod,
  withAndroidManifest,
  withProjectBuildGradle,
  withAppBuildGradle,
} = require('@expo/config-plugins');
const fs = require('fs');
const path = require('path');

/**
 * Expo Config Plugin to inject native Android iMin Printer SDK V2.0
 * (IminPrinterLibrary:V2.0.0.18) during managed prebuild / EAS Build.
 * Keeps the existing USB Host plugin completely untouched.
 */
function withIminPrinter(config) {
  // 1. Add JitPack repository to root android/build.gradle
  config = withProjectBuildGradle(config, (config) => {
    let contents = config.modResults.contents;
    if (!contents.includes('https://jitpack.io')) {
      contents = contents.replace(
        /allprojects\s*\{\s*repositories\s*\{/,
        "allprojects {\n    repositories {\n        maven { url 'https://jitpack.io' }"
      );
      config.modResults.contents = contents;
    }
    return config;
  });

  // 2. Add IminPrinterLibrary:V2.0.0.18 dependency to android/app/build.gradle
  config = withAppBuildGradle(config, (config) => {
    let contents = config.modResults.contents;
    const dep = "implementation 'com.github.iminsoftware:IminPrinterLibrary:V2.0.0.18'";
    if (!contents.includes('IminPrinterLibrary')) {
      contents = contents.replace(
        /dependencies\s*\{/,
        `dependencies {\n    ${dep}`
      );
      config.modResults.contents = contents;
    }
    return config;
  });

  // 3. Add <queries> package visibility for Android 11+/15 AIDL service binding
  config = withAndroidManifest(config, async (config) => {
    const manifest = config.modResults.manifest;
    if (!manifest.queries) {
      manifest.queries = [{}];
    }
    const queriesBlock = manifest.queries[0];
    if (!queriesBlock.package) {
      queriesBlock.package = [];
    }
    const iminPkg = 'com.imin.printerservice';
    const hasIminQuery = queriesBlock.package.some(
      (p) => p.$ && p.$['android:name'] === iminPkg
    );
    if (!hasIminQuery) {
      queriesBlock.package.push({
        $: { 'android:name': iminPkg },
      });
    }
    return config;
  });

  // 4. Inject IminPrinterModule.kt, IminPrinterPackage.kt, and register in MainApplication.kt
  config = withDangerousMod(config, [
    'android',
    async (config) => {
      const projectRoot = config.modRequest.projectRoot;
      const javaDir = path.join(
        projectRoot,
        'android',
        'app',
        'src',
        'main',
        'java',
        'com',
        'unipro',
        'smart_cafe'
      );

      if (!fs.existsSync(javaDir)) {
        fs.mkdirSync(javaDir, { recursive: true });
      }

      const iminModuleCode = `package com.unipro.smart_cafe

import android.os.Handler
import android.os.Looper
import android.util.Base64
import com.facebook.react.bridge.*
import com.imin.printer.INeoPrinterCallback
import com.imin.printer.InitPrinterCallback
import com.imin.printer.PrinterHelper
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

class IminPrinterModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "IminPrinterModule"

    private val printExecutor = Executors.newSingleThreadExecutor()
    private val isPrinting = AtomicBoolean(false)
    @Volatile
    private var serviceInitialized = false

    private fun mapStatusCode(code: Int): WritableMap {
        val map = Arguments.createMap()
        map.putInt("code", code)
        when (code) {
            0 -> {
                map.putBoolean("ready", true)
                map.putString("status", "CONNECTED")
                map.putString("message", "iMin printer ready")
            }
            -1 -> {
                map.putBoolean("ready", false)
                map.putString("status", "OFFLINE")
                map.putString("message", "iMin printer service disconnected")
            }
            3 -> {
                map.putBoolean("ready", false)
                map.putString("status", "ERROR")
                map.putString("message", "Printer cover is open")
            }
            4 -> {
                map.putBoolean("ready", false)
                map.putString("status", "ERROR")
                map.putString("message", "Printer head overheated")
            }
            7 -> {
                map.putBoolean("ready", false)
                map.putString("status", "ERROR")
                map.putString("message", "Out of paper")
            }
            else -> {
                map.putBoolean("ready", false)
                map.putString("status", "ERROR")
                map.putString("message", "iMin printer status code: $code")
            }
        }
        return map
    }

    private fun queryStatusSafe(): Int {
        return try {
            PrinterHelper.getInstance().printerStatus
        } catch (t: Throwable) {
            -1
        }
    }

    @ReactMethod
    fun initPrinter(promise: Promise) {
        try {
            val helper = PrinterHelper.getInstance()
            val settled = AtomicBoolean(false)
            val handler = Handler(Looper.getMainLooper())

            val timeoutRunnable = Runnable {
                if (settled.compareAndSet(false, true)) {
                    val status = queryStatusSafe()
                    serviceInitialized = status != -1
                    promise.resolve(mapStatusCode(status))
                }
            }

            val bound = helper.initPrinterService(reactApplicationContext, object : InitPrinterCallback {
                override fun onConnected() {
                    handler.removeCallbacks(timeoutRunnable)
                    serviceInitialized = true
                    if (settled.compareAndSet(false, true)) {
                        val status = queryStatusSafe()
                        promise.resolve(mapStatusCode(status))
                    }
                }

                override fun onDisconnected() {
                    handler.removeCallbacks(timeoutRunnable)
                    serviceInitialized = false
                    if (settled.compareAndSet(false, true)) {
                        promise.resolve(mapStatusCode(-1))
                    }
                }
            })

            if (!bound) {
                serviceInitialized = false
                if (settled.compareAndSet(false, true)) {
                    promise.resolve(mapStatusCode(-1))
                }
                return
            }

            handler.postDelayed(timeoutRunnable, 3000L)
        } catch (t: Throwable) {
            serviceInitialized = false
            val map = mapStatusCode(-1)
            map.putString("message", "iMin printer service unavailable: \${t.message}")
            promise.resolve(map)
        }
    }

    @ReactMethod
    fun getPrinterStatus(promise: Promise) {
        try {
            val status = queryStatusSafe()
            promise.resolve(mapStatusCode(status))
        } catch (t: Throwable) {
            promise.resolve(mapStatusCode(-1))
        }
    }

    @ReactMethod
    fun testPrint(promise: Promise) {
        if (!isPrinting.compareAndSet(false, true)) {
            promise.reject("PRINT_BUSY", "Another iMin print job is already in progress.")
            return
        }
        printExecutor.execute {
            try {
                val helper = PrinterHelper.getInstance()
                val status = queryStatusSafe()
                if (status != 0) {
                    isPrinting.set(false)
                    val info = mapStatusCode(status)
                    promise.reject("IMIN_NOT_READY", info.getString("message") ?: "iMin printer not ready")
                    return@execute
                }
                val settled = AtomicBoolean(false)
                val mainHandler = Handler(Looper.getMainLooper())
                val timeoutRunnable = Runnable {
                    if (settled.compareAndSet(false, true)) {
                        isPrinting.set(false)
                        val latestStatus = queryStatusSafe()
                        if (latestStatus == 0) {
                            promise.resolve(true)
                        } else {
                            val info = mapStatusCode(latestStatus)
                            promise.reject("IMIN_TIMEOUT", info.getString("message") ?: "iMin test print timed out")
                        }
                    }
                }
                helper.printerSelfChecking(object : INeoPrinterCallback() {
                    override fun onRunResult(isSuccess: Boolean) {
                        if (!isSuccess) {
                            mainHandler.removeCallbacks(timeoutRunnable)
                            if (settled.compareAndSet(false, true)) {
                                isPrinting.set(false)
                                promise.reject("IMIN_TEST_FAILED", "iMin self-check test print failed")
                            }
                        } else {
                            mainHandler.postDelayed(timeoutRunnable, 10000L)
                        }
                    }

                    override fun onReturnString(result: String?) {}

                    override fun onRaiseException(code: Int, msg: String?) {
                        mainHandler.removeCallbacks(timeoutRunnable)
                        if (settled.compareAndSet(false, true)) {
                            isPrinting.set(false)
                            promise.reject("IMIN_EXCEPTION_\$code", msg ?: "iMin printer error (\$code)")
                        }
                    }

                    override fun onPrintResult(code: Int, msg: String?) {
                        mainHandler.removeCallbacks(timeoutRunnable)
                        if (settled.compareAndSet(false, true)) {
                            isPrinting.set(false)
                            if (code == 0 || code == 1) {
                                promise.resolve(true)
                            } else {
                                promise.reject("IMIN_PRINT_ERR_\$code", msg ?: "iMin print result error (\$code)")
                            }
                        }
                    }
                })
            } catch (t: Throwable) {
                isPrinting.set(false)
                promise.reject("IMIN_ERROR", t.message ?: "iMin test print error", t)
            }
        }
    }

    @ReactMethod
    fun sendRawData(base64Data: String, promise: Promise) {
        if (!isPrinting.compareAndSet(false, true)) {
            promise.reject("PRINT_BUSY", "Another iMin print job is already in progress.")
            return
        }
        printExecutor.execute {
            try {
                val bytes = Base64.decode(base64Data, Base64.DEFAULT)
                val helper = PrinterHelper.getInstance()
                val status = queryStatusSafe()
                if (status != 0) {
                    isPrinting.set(false)
                    val info = mapStatusCode(status)
                    promise.reject("IMIN_NOT_READY", info.getString("message") ?: "iMin printer not ready")
                    return@execute
                }

                val settled = AtomicBoolean(false)
                val mainHandler = Handler(Looper.getMainLooper())
                val timeoutRunnable = Runnable {
                    if (settled.compareAndSet(false, true)) {
                        isPrinting.set(false)
                        val latestStatus = queryStatusSafe()
                        if (latestStatus == 0) {
                            promise.resolve(true)
                        } else {
                            val info = mapStatusCode(latestStatus)
                            promise.reject("IMIN_TIMEOUT", info.getString("message") ?: "iMin print timed out")
                        }
                    }
                }
                helper.sendRAWData(bytes, object : INeoPrinterCallback() {
                    override fun onRunResult(isSuccess: Boolean) {
                        if (!isSuccess) {
                            mainHandler.removeCallbacks(timeoutRunnable)
                            if (settled.compareAndSet(false, true)) {
                                isPrinting.set(false)
                                promise.reject("IMIN_RUN_FAILED", "iMin sendRAWData returned false")
                            }
                        } else {
                            mainHandler.postDelayed(timeoutRunnable, 10000L)
                        }
                    }

                    override fun onReturnString(result: String?) {}

                    override fun onRaiseException(code: Int, msg: String?) {
                        mainHandler.removeCallbacks(timeoutRunnable)
                        if (settled.compareAndSet(false, true)) {
                            isPrinting.set(false)
                            promise.reject("IMIN_EXCEPTION_\$code", msg ?: "iMin printer error (\$code)")
                        }
                    }

                    override fun onPrintResult(code: Int, msg: String?) {
                        mainHandler.removeCallbacks(timeoutRunnable)
                        if (settled.compareAndSet(false, true)) {
                            isPrinting.set(false)
                            if (code == 0 || code == 1) {
                                promise.resolve(true)
                            } else {
                                promise.reject("IMIN_PRINT_ERR_\$code", msg ?: "iMin print error (\$code)")
                            }
                        }
                    }
                })
            } catch (t: Throwable) {
                isPrinting.set(false)
                promise.reject("IMIN_PRINT_FAILED", t.message ?: "Failed to print on iMin printer", t)
            }
        }
    }

    @ReactMethod
    fun disconnect(promise: Promise) {
        try {
            PrinterHelper.getInstance().deInitPrinterService(reactApplicationContext)
            serviceInitialized = false
            promise.resolve(true)
        } catch (_: Throwable) {
            promise.resolve(true)
        }
    }
}
`;

      const iminPackageCode = `package com.unipro.smart_cafe

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

class IminPrinterPackage : ReactPackage {
    override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> {
        return listOf(IminPrinterModule(reactContext))
    }

    override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> {
        return emptyList()
    }
}
`;

      fs.writeFileSync(path.join(javaDir, 'IminPrinterModule.kt'), iminModuleCode, 'utf8');
      fs.writeFileSync(path.join(javaDir, 'IminPrinterPackage.kt'), iminPackageCode, 'utf8');

      // Register IminPrinterPackage in MainApplication.kt
      const mainAppPath = path.join(javaDir, 'MainApplication.kt');
      if (fs.existsSync(mainAppPath)) {
        let mainAppContent = fs.readFileSync(mainAppPath, 'utf8');
        if (!mainAppContent.includes('IminPrinterPackage')) {
          mainAppContent = mainAppContent.replace(
            'PackageList(this).packages.apply {',
            'PackageList(this).packages.apply {\n              add(IminPrinterPackage())'
          );
          fs.writeFileSync(mainAppPath, mainAppContent, 'utf8');
        }
      }

      return config;
    },
  ]);

  return config;
}

module.exports = withIminPrinter;
