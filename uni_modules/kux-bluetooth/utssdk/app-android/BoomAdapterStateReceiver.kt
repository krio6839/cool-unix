package uts.sdk.modules.kuxBluetooth

import android.bluetooth.BluetoothAdapter
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build

/**
 * BOOM PATCH: 监听系统蓝牙开关。
 *
 * kux 原逻辑只在 open/close 时手动回调，用户下拉关蓝牙时 App 收不到通知。
 * 这里注册系统广播，STATE_OFF / STATE_ON 直接透传给 UTS 侧。
 */
object BoomAdapterStateReceiver {
    private var receiver: BroadcastReceiver? = null
    private var appContext: Context? = null

    fun register(context: Context, onStateChange: (Int) -> Unit) {
        if (receiver != null) return
        appContext = context.applicationContext
        receiver = object : BroadcastReceiver() {
            override fun onReceive(ctx: Context?, intent: Intent?) {
                if (intent?.action == BluetoothAdapter.ACTION_STATE_CHANGED) {
                    val state = intent.getIntExtra(
                        BluetoothAdapter.EXTRA_STATE,
                        BluetoothAdapter.ERROR
                    )
                    onStateChange(state)
                }
            }
        }
        val filter = IntentFilter(BluetoothAdapter.ACTION_STATE_CHANGED)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            appContext?.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            appContext?.registerReceiver(receiver, filter)
        }
    }

    fun unregister() {
        val ctx = appContext
        val r = receiver
        if (ctx != null && r != null) {
            try {
                ctx.unregisterReceiver(r)
            } catch (_: IllegalArgumentException) {
                // 已经注销过，忽略
            }
        }
        receiver = null
        appContext = null
    }
}
