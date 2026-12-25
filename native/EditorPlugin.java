package com.nexus.cut;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Base64;

import androidx.media3.common.Effect;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.audio.AudioProcessor;
import androidx.media3.common.audio.SonicAudioProcessor;
import androidx.media3.effect.*;
import androidx.media3.transformer.*;

import com.getcapacitor.*;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.common.collect.ImmutableList;

import java.io.*;
import java.util.ArrayList;
import java.util.List;

/** ویرایش سخت‌افزاری با Media3 و ذخیره در گالری */
@CapacitorPlugin(name = "Editor", permissions = {
    @Permission(alias = "storage", strings = { Manifest.permission.WRITE_EXTERNAL_STORAGE })
})
public class EditorPlugin extends Plugin {
    private final Handler main = new Handler(Looper.getMainLooper());
    private Transformer transformer;
    private PluginCall active;
    private File temp;

    @PluginMethod
    public void export(PluginCall call) {
        if (Build.VERSION.SDK_INT < 29 && getPermissionState("storage") != PermissionState.GRANTED) {
            requestPermissionForAlias("storage", call, "permissionDone");
            return;
        }
        main.post(() -> start(call));
    }

    @PermissionCallback
    private void permissionDone(PluginCall call) {
        if (getPermissionState("storage") == PermissionState.GRANTED) main.post(() -> start(call));
        else call.reject("اجازه‌ی ذخیره داده نشد");
    }

    private void start(PluginCall call) {
        if (active != null) { call.reject("پردازش دیگری در جریان است"); return; }
        try {
            MediaItem.ClippingConfiguration clip = new MediaItem.ClippingConfiguration.Builder()
                .setStartPositionMs(call.getInt("startMs", 0))
                .setEndPositionMs(call.getInt("endMs", 0))
                .build();
            MediaItem item = new MediaItem.Builder()
                .setUri(call.getString("path")).setClippingConfiguration(clip).build();

            // ترتیب: برش تصویر، چرخش، قرینه، رنگ، اندازه، متن
            List<Effect> video = new ArrayList<>();
            List<AudioProcessor> audio = new ArrayList<>();
            JSObject crop = call.getObject("crop");
            if (crop != null) {
                float x = (float) crop.getDouble("x"), y = (float) crop.getDouble("y");
                float w = (float) crop.getDouble("w"), h = (float) crop.getDouble("h");
                video.add(new Crop(x * 2 - 1, (x + w) * 2 - 1, 1 - (y + h) * 2, 1 - y * 2));
            }
            int rotate = call.getInt("rotate", 0);
            if (rotate != 0) video.add(new ScaleAndRotateTransformation.Builder()
                .setRotationDegrees(360 - rotate).build());
            boolean flipH = call.getBoolean("flipH", false), flipV = call.getBoolean("flipV", false);
            if (flipH || flipV) video.add(new ScaleAndRotateTransformation.Builder()
                .setScale(flipH ? -1 : 1, flipV ? -1 : 1).build());

            float brightness = call.getFloat("brightness", 0f);
            float contrast = call.getFloat("contrast", 0f);
            float saturation = call.getFloat("saturation", 0f);
            if (brightness != 0) video.add(new Brightness(brightness));
            if (contrast != 0) video.add(new Contrast(contrast));
            if (saturation != 0) video.add(new HslAdjustment.Builder().adjustSaturation(saturation).build());

            int height = call.getInt("height", 0);
            if (height > 0) video.add(Presentation.createForHeight(height));
            int fps = call.getInt("fps", 0);
            if (fps > 0) video.add(FrameDropEffect.createDefaultFrameDropEffect(fps));
            String overlay = call.getString("overlay");
            if (overlay != null) {
                byte[] png = Base64.decode(overlay, Base64.DEFAULT);
                Bitmap bitmap = BitmapFactory.decodeByteArray(png, 0, png.length);
                video.add(new OverlayEffect(ImmutableList.of(BitmapOverlay.createStaticBitmapOverlay(bitmap))));
            }
            float speed = call.getFloat("speed", 1f);
            if (speed != 1f) {
                video.add(new SpeedChangeEffect(speed));
                SonicAudioProcessor sonic = new SonicAudioProcessor();
                sonic.setSpeed(speed);
                audio.add(sonic);
            }

            Transformer.Builder builder = new Transformer.Builder(getContext())
                .experimentalSetTrimOptimizationEnabled(true)
                .addListener(new Transformer.Listener() {
                    @Override
                    public void onCompleted(Composition composition, ExportResult result) {
                        new Thread(() -> publish()).start();
                    }
                    @Override
                    public void onError(Composition composition, ExportResult result, ExportException error) {
                        fail("ساخت خروجی ناموفق بود: " + error.getMessage());
                    }
                });
            int bitrate = call.getInt("bitrate", 0);
            if (bitrate > 0) {
                builder.setVideoMimeType(MimeTypes.VIDEO_H264).setEncoderFactory(
                    new DefaultEncoderFactory.Builder(getContext()).setRequestedVideoEncoderSettings(
                        new VideoEncoderSettings.Builder().setBitrate(bitrate).build()).build());
            }

            temp = new File(getContext().getCacheDir(), "nexuscut-" + System.currentTimeMillis() + ".mp4");
            EditedMediaItem edited = new EditedMediaItem.Builder(item)
                .setRemoveAudio(call.getBoolean("mute", false))
                .setEffects(new Effects(audio, video)).build();
            active = call;
            transformer = builder.build();
            transformer.start(edited, temp.getAbsolutePath());
            report();
        } catch (Exception e) {
            active = call;
            fail("شروع پردازش ناموفق بود: " + e.getMessage());
        }
    }

    private void report() {
        main.postDelayed(() -> {
            if (transformer == null) return;
            ProgressHolder holder = new ProgressHolder();
            if (transformer.getProgress(holder) == Transformer.PROGRESS_STATE_AVAILABLE) {
                notifyListeners("progress", new JSObject().put("value", holder.progress));
            }
            report();
        }, 250);
    }

    private void publish() {
        ContentResolver resolver = getContext().getContentResolver();
        Uri target = null;
        try {
            ContentValues values = new ContentValues();
            values.put(MediaStore.Video.Media.DISPLAY_NAME, temp.getName());
            values.put(MediaStore.Video.Media.MIME_TYPE, "video/mp4");
            if (Build.VERSION.SDK_INT >= 29) {
                values.put(MediaStore.Video.Media.RELATIVE_PATH, Environment.DIRECTORY_MOVIES + "/NexusCut");
                values.put(MediaStore.Video.Media.IS_PENDING, 1);
            } else {
                File dir = new File(Environment.getExternalStoragePublicDirectory(
                    Environment.DIRECTORY_MOVIES), "NexusCut");
                dir.mkdirs();
                values.put(MediaStore.Video.Media.DATA, new File(dir, temp.getName()).getAbsolutePath());
            }
            target = resolver.insert(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, values);
            try (InputStream in = new FileInputStream(temp);
                 OutputStream out = resolver.openOutputStream(target)) {
                byte[] buffer = new byte[1 << 17];
                int read;
                while ((read = in.read(buffer)) != -1) out.write(buffer, 0, read);
            }
            if (Build.VERSION.SDK_INT >= 29) {
                values.clear();
                values.put(MediaStore.Video.Media.IS_PENDING, 0);
                resolver.update(target, values, null, null);
            }
            JSObject result = new JSObject().put("uri", target.toString()).put("size", temp.length());
            main.post(() -> { if (active != null) active.resolve(result); reset(); });
        } catch (Exception e) {
            if (target != null) resolver.delete(target, null, null);
            main.post(() -> fail("ذخیره در گالری ناموفق بود: " + e.getMessage()));
        }
    }

    private void fail(String message) {
        if (active != null) active.reject(message);
        reset();
    }

    private void reset() {
        if (temp != null) temp.delete();
        temp = null;
        active = null;
        transformer = null;
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        main.post(() -> {
            if (transformer != null) { transformer.cancel(); fail("cancelled"); }
            call.resolve();
        });
    }

    @PluginMethod
    public void share(PluginCall call) {
        Intent send = new Intent(Intent.ACTION_SEND).setType("video/mp4")
            .putExtra(Intent.EXTRA_STREAM, Uri.parse(call.getString("uri")))
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        getActivity().startActivity(Intent.createChooser(send, "اشتراک‌گذاری"));
        call.resolve();
    }
}
