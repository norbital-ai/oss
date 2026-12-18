package ai.norbital.shell;

import android.Manifest;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Bundle;
import android.os.Looper;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Map;
import org.json.JSONObject;

/** Implements the shell's watcher interface with Android providers, including on phones without GMS. */
@CapacitorPlugin(name = "BackgroundGeolocation", permissions = {
    @Permission(alias = "location", strings = {
        Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION
    })
})
public final class SystemLocationPlugin extends Plugin {
    // All transitions, including late permission and location callbacks, run on the main thread.
    private final Map<String, Watch> watches = new HashMap<>();
    private int sharing;
    private boolean destroyed;

    private LocationManager manager() { return getContext().getSystemService(LocationManager.class); }
    private Intent service() { return new Intent(getContext(), LocationSharingService.class); }

    private final class Watch implements LocationListener {
        final PluginCall call;
        final boolean background;
        boolean started;
        AlertDialog prompt;

        Watch(PluginCall call) {
            this.call = call;
            background = call.getString("backgroundMessage") != null;
        }

        void request() {
            if (!watches.containsKey(call.getCallbackId())) return;
            if (allowed(Manifest.permission.ACCESS_COARSE_LOCATION)) begin();
            else if (call.getBoolean("requestPermissions", true))
                requestPermissionForAlias("location", call, "permissionResult");
            else deny();
        }

        void deny() {
            if (watches.containsKey(call.getCallbackId())) {
                call.reject(getContext().getString(R.string.location_declined), "NOT_AUTHORIZED");
                remove(call.getCallbackId());
            }
        }

        void unavailable() {
            call.reject(getContext().getString(R.string.location_unavailable), "UNAVAILABLE");
            remove(call.getCallbackId());
        }

        void begin() {
            LocationManager lm = manager();
            try {
                boolean gps = allowed(Manifest.permission.ACCESS_FINE_LOCATION) && lm.isProviderEnabled(LocationManager.GPS_PROVIDER);
                boolean network = lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER);
                if (!gps && !network) { unavailable(); return; }
                if (background) {
                    if (sharing == 0) ContextCompat.startForegroundService(getContext(), service());
                    sharing++;
                }
                started = true;
                if (gps) lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, 5000, 0, this, Looper.getMainLooper());
                if (network) lm.requestLocationUpdates(LocationManager.NETWORK_PROVIDER, 5000, 0, this, Looper.getMainLooper());
            } catch (SecurityException e) {
                deny();
            } catch (IllegalArgumentException | IllegalStateException e) {
                unavailable();
            }
        }

        @Override
        public void onLocationChanged(Location point) {
            if (watches.get(call.getCallbackId()) != this) return;
            JSObject result = new JSObject();
            result.put("latitude", point.getLatitude());
            result.put("longitude", point.getLongitude());
            result.put("accuracy", point.getAccuracy());
            result.put("altitude", point.hasAltitude() ? point.getAltitude() : JSONObject.NULL);
            result.put("altitudeAccuracy", android.os.Build.VERSION.SDK_INT >= 26 && point.hasVerticalAccuracy()
                ? point.getVerticalAccuracyMeters() : JSONObject.NULL);
            result.put("speed", point.hasSpeed() ? point.getSpeed() : JSONObject.NULL);
            result.put("bearing", point.hasBearing() ? point.getBearing() : JSONObject.NULL);
            result.put("time", point.getTime());
            call.resolve(result);
        }
        @Override public void onStatusChanged(String provider, int status, Bundle extras) {}
        @Override public void onProviderEnabled(String provider) {}
        @Override public void onProviderDisabled(String provider) {
            if (!manager().isProviderEnabled(LocationManager.GPS_PROVIDER)
                && !manager().isProviderEnabled(LocationManager.NETWORK_PROVIDER)) unavailable();
        }
    }

    private boolean allowed(String permission) {
        return ContextCompat.checkSelfPermission(getContext(), permission) == PackageManager.PERMISSION_GRANTED;
    }

    @PluginMethod(returnType = PluginMethod.RETURN_CALLBACK)
    public void addWatcher(PluginCall call) {
        call.setKeepAlive(true);
        getActivity().runOnUiThread(() -> {
            if (destroyed || getActivity().isFinishing()) { call.release(bridge); return; }
            Watch watch = new Watch(call);
            watches.put(call.getCallbackId(), watch);
            if (watch.background && sharing == 0) {
                watch.prompt = new AlertDialog.Builder(getActivity())
                    .setTitle(R.string.location_title)
                    .setMessage(getContext().getString(R.string.location_consent, getContext().getString(R.string.app_name)))
                    .setPositiveButton(android.R.string.ok, (dialog, button) -> watch.request())
                    .setNegativeButton(android.R.string.cancel, (dialog, button) -> watch.deny())
                    .setOnCancelListener(dialog -> watch.deny()).show();
            } else watch.request();
        });
    }

    @PermissionCallback
    private void permissionResult(PluginCall call) {
        Watch watch = watches.get(call.getCallbackId());
        if (watch == null) return;
        if (allowed(Manifest.permission.ACCESS_COARSE_LOCATION)) watch.begin();
        else watch.deny();
    }

    private void remove(String id) {
        Watch watch = watches.remove(id);
        if (watch == null) return;
        if (watch.prompt != null) watch.prompt.dismiss();
        if (watch.started) {
            manager().removeUpdates(watch);
            if (watch.background && --sharing == 0) getContext().stopService(service());
        }
        watch.call.release(bridge);
    }

    @PluginMethod
    public void removeWatcher(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            remove(call.getString("id"));
            call.resolve();
        });
    }

    @Override
    protected void handleOnDestroy() {
        destroyed = true;
        for (String id : new ArrayList<>(watches.keySet())) remove(id);
    }
}
