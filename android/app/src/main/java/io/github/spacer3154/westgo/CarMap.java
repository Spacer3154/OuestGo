package io.github.spacer3154.westgo;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.ColorMatrix;
import android.graphics.ColorMatrixColorFilter;
import android.graphics.DashPathEffect;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.location.Location;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.util.LruCache;
import android.view.Surface;
import androidx.annotation.NonNull;
import androidx.car.app.SurfaceCallback;
import androidx.car.app.SurfaceContainer;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Carte de l'écran Android Auto, dessinée directement sur la surface fournie par la voiture.
 *
 * Fond : Plan IGN (Géoplateforme, tuiles raster gratuites et sans clé, licence Etalab), assombri en mode
 * nuit, avec cache disque. Par-dessus : le tracé du trajet (couleurs des lignes, voiture en bleu), les
 * zones de contrôle (portions du tracé, jamais de point radar), les incidents de trafic et la position.
 * La carte suit la position (nord en haut) ; on peut la déplacer et zoomer depuis la voiture.
 */
final class CarMap implements SurfaceCallback {

    private static final String TAG = "WestGoCar";
    private static final String TILE_URL = "https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0"
        + "&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&TILEMATRIXSET=PM&FORMAT=image/png"
        + "&TILEMATRIX=%d&TILEROW=%d&TILECOL=%d";
    private static final int MIN_Z = 5, MAX_Z = 19;
    private static final long DISK_MAX_AGE_MS = 30L * 24 * 3600 * 1000;

    private final Context ctx;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService pool = Executors.newFixedThreadPool(2);
    private final LruCache<String, Bitmap> cache = new LruCache<String, Bitmap>(24 * 1024 * 1024) {
        @Override
        protected int sizeOf(String key, Bitmap b) {
            return b.getByteCount();
        }
    };
    private final Map<String, Long> pending = new HashMap<>();
    private final File diskDir;

    private Surface surface;
    private int width, height, dpi = 160;
    private Rect visible, stable;
    private boolean dark;

    double zoom = 16;
    private boolean userZoom = false;
    boolean follow = true;
    private double centerLat = 48.11, centerLon = -1.68; // Rennes, avant la première position
    private boolean haveCenter = false;
    private boolean drawQueued = false;
    private boolean closed = false;

    CarMap(Context ctx, boolean dark) {
        this.ctx = ctx.getApplicationContext();
        this.dark = dark;
        diskDir = new File(this.ctx.getCacheDir(), "car-tiles");
        pool.execute(this::pruneDisk);
    }

    void setDark(boolean d) {
        if (d != dark) {
            dark = d;
            requestDraw();
        }
    }

    void close() {
        closed = true;
        pool.shutdownNow();
        main.removeCallbacksAndMessages(null);
    }

    // ---------------------------------------------------------------- commandes de la voiture

    void zoomBy(double dz) {
        zoom = Math.max(MIN_Z, Math.min(MAX_Z, zoom + dz));
        userZoom = true;
        requestDraw();
    }

    void recenter() {
        follow = true;
        userZoom = false;
        requestDraw();
    }

    @Override
    public void onSurfaceAvailable(@NonNull SurfaceContainer c) {
        surface = c.getSurface();
        width = c.getWidth();
        height = c.getHeight();
        dpi = c.getDpi() > 0 ? c.getDpi() : 160;
        requestDraw();
    }

    @Override
    public void onSurfaceDestroyed(@NonNull SurfaceContainer c) {
        surface = null;
    }

    @Override
    public void onVisibleAreaChanged(@NonNull Rect r) {
        visible = new Rect(r);
        requestDraw();
    }

    @Override
    public void onStableAreaChanged(@NonNull Rect r) {
        stable = new Rect(r);
        requestDraw();
    }

    @Override
    public void onScroll(float dx, float dy) {
        double ts = tileSize();
        double n = Math.pow(2, zoom) * ts;
        double[] c = worldPx(centerLat, centerLon, n);
        double[] ll = fromWorldPx(c[0] + dx, c[1] + dy, n);
        centerLat = ll[0];
        centerLon = ll[1];
        follow = false;
        requestDraw();
    }

    @Override
    public void onFling(float vx, float vy) {}

    @Override
    public void onScale(float fx, float fy, float factor) {
        if (factor <= 0) return;
        zoomBy(Math.log(factor) / Math.log(2));
    }

    // ---------------------------------------------------------------- dessin

    void requestDraw() {
        if (drawQueued || closed) return;
        drawQueued = true;
        main.post(() -> {
            drawQueued = false;
            draw();
        });
    }

    private double tileSize() {
        return 256 * Math.max(1, dpi / 160.0);
    }

    private Rect area() {
        Rect a = visible != null && !visible.isEmpty() ? visible : new Rect(0, 0, width, height);
        return a;
    }

    private void draw() {
        Surface s = surface;
        if (s == null || !s.isValid() || width == 0 || closed) return;
        Location f = CarHub.freshFix();
        Rect a = area();
        boolean moving = f != null && f.hasSpeed() && f.getSpeed() > 3;
        if (follow && f != null) {
            centerLat = f.getLatitude();
            centerLon = f.getLongitude();
            haveCenter = true;
            if (!userZoom) {
                double v = f.hasSpeed() ? f.getSpeed() : 0;
                zoom = CarHub.isDrive() || v > 8 ? (v > 25 ? 14 : v > 14 ? 15 : 16) : 17;
            }
        } else if (!haveCenter && !Double.isNaN(CarHub.destLat)) {
            centerLat = CarHub.destLat;
            centerLon = CarHub.destLon;
            haveCenter = true;
        }
        // point d'ancrage : position un peu basse en roulant, pour voir loin devant
        float ax = a.exactCenterX();
        float ay = follow && moving ? a.top + a.height() * 0.64f : a.exactCenterY();

        Canvas c = null;
        try {
            c = s.lockHardwareCanvas();
            c.drawColor(dark ? 0xFF1B1F24 : 0xFFEDEBE6);
            drawTiles(c, ax, ay);
            drawRoute(c, ax, ay);
            drawZonesAndTraffic(c, ax, ay);
            if (f != null) drawMe(c, f, ax, ay);
            drawOverlay(c, a);
        } catch (Exception e) {
            Log.w(TAG, "Dessin de la carte", e);
        } finally {
            if (c != null) {
                try {
                    s.unlockCanvasAndPost(c);
                } catch (Exception ignored) {
                }
            }
        }
    }

    private double worldN() {
        return Math.pow(2, zoom) * tileSize();
    }

    private static double[] worldPx(double lat, double lon, double n) {
        double x = (lon + 180) / 360 * n;
        double sin = Math.sin(Math.toRadians(Math.max(-85, Math.min(85, lat))));
        double y = (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * n;
        return new double[] { x, y };
    }

    private static double[] fromWorldPx(double x, double y, double n) {
        double lon = x / n * 360 - 180;
        double lat = Math.toDegrees(Math.atan(Math.sinh(Math.PI * (1 - 2 * y / n))));
        return new double[] { lat, lon };
    }

    /** Coordonnées écran d'un point. */
    private float[] screen(double lat, double lon, float ax, float ay, double n, double[] c0) {
        double[] p = worldPx(lat, lon, n);
        return new float[] { (float) (p[0] - c0[0] + ax), (float) (p[1] - c0[1] + ay) };
    }

    private void drawTiles(Canvas c, float ax, float ay) {
        int z = (int) Math.max(MIN_Z, Math.min(MAX_Z, Math.round(zoom)));
        double ts = tileSize() * Math.pow(2, zoom - z);
        double n = Math.pow(2, z) * ts;
        double[] c0 = worldPx(centerLat, centerLon, n);
        double left = c0[0] - ax, top = c0[1] - ay;
        int x0 = (int) Math.floor(left / ts), y0 = (int) Math.floor(top / ts);
        int x1 = (int) Math.floor((left + width) / ts), y1 = (int) Math.floor((top + height) / ts);
        int max = 1 << z;
        Paint p = new Paint(Paint.FILTER_BITMAP_FLAG);
        if (dark) p.setColorFilter(DARK);
        RectF dst = new RectF();
        Rect src = new Rect();
        for (int ty = Math.max(0, y0); ty <= Math.min(max - 1, y1); ty++) {
            for (int tx = x0; tx <= x1; tx++) {
                int wx = ((tx % max) + max) % max;
                float l = (float) (tx * ts - left), t = (float) (ty * ts - top);
                dst.set(l, t, (float) (l + ts) + 0.5f, (float) (t + ts) + 0.5f);
                Bitmap b = tile(z, wx, ty, true);
                if (b != null) {
                    c.drawBitmap(b, null, dst, p);
                    continue;
                }
                // en attendant la tuile : la tuile parente, agrandie
                for (int up = 1; up <= 3 && z - up >= 0; up++) {
                    Bitmap pb = tile(z - up, wx >> up, ty >> up, false);
                    if (pb == null) continue;
                    int part = pb.getWidth() >> up;
                    int sx = (wx & ((1 << up) - 1)) * part, sy = (ty & ((1 << up) - 1)) * part;
                    src.set(sx, sy, sx + part, sy + part);
                    c.drawBitmap(pb, src, dst, p);
                    break;
                }
            }
        }
    }

    private void drawRoute(Canvas c, float ax, float ay) {
        if (CarHub.lines.isEmpty()) return;
        double n = worldN();
        double[] c0 = worldPx(centerLat, centerLon, n);
        float dp = dpi / 160f;
        Paint casing = stroke(dark ? 0xFF0B0E12 : 0xFFFFFFFF, 11 * dp);
        Paint line = stroke(0, 7 * dp);
        for (CarHub.Line ln : CarHub.lines) {
            Path path = path(ln.lat, ln.lon, ax, ay, n, c0);
            line.setColor(ln.color | 0xFF000000);
            line.setPathEffect(ln.dashed ? new DashPathEffect(new float[] { 4 * dp, 7 * dp }, 0) : null);
            line.setStrokeWidth(ln.dashed ? 5 * dp : 7 * dp);
            if (!ln.dashed) c.drawPath(path, casing);
            c.drawPath(path, line);
        }
        // partie déjà parcourue en voiture, grisée
        CarDrive d = CarHub.drive;
        if (d != null && d.located() && d.along > 0) {
            int k = 0;
            while (k < d.cum.length - 1 && d.cum[k + 1] <= d.along) k++;
            double[] la = new double[k + 2], lo = new double[k + 2];
            System.arraycopy(d.lat, 0, la, 0, k + 1);
            System.arraycopy(d.lon, 0, lo, 0, k + 1);
            double segLen = k + 1 < d.cum.length ? d.cum[k + 1] - d.cum[k] : 0;
            double t = segLen > 0 ? (d.along - d.cum[k]) / segLen : 0;
            int k1 = Math.min(d.lat.length - 1, k + 1);
            la[k + 1] = d.lat[k] + (d.lat[k1] - d.lat[k]) * t;
            lo[k + 1] = d.lon[k] + (d.lon[k1] - d.lon[k]) * t;
            line.setPathEffect(null);
            line.setStrokeWidth(7 * dp);
            line.setColor(dark ? 0xFF5A6270 : 0xFFA3AAB5);
            c.drawPath(path(la, lo, ax, ay, n, c0), line);
        }
        // destination
        if (!Double.isNaN(CarHub.destLat)) {
            float[] q = screen(CarHub.destLat, CarHub.destLon, ax, ay, n, c0);
            Paint pin = new Paint(Paint.ANTI_ALIAS_FLAG);
            pin.setColor(0xFFFFFFFF);
            c.drawCircle(q[0], q[1], 10 * dp, pin);
            pin.setColor(0xFFD92D20);
            c.drawCircle(q[0], q[1], 7 * dp, pin);
        }
    }

    private void drawZonesAndTraffic(Canvas c, float ax, float ay) {
        CarDrive d = CarHub.drive;
        if (d == null) return;
        double n = worldN();
        double[] c0 = worldPx(centerLat, centerLon, n);
        float dp = dpi / 160f;
        Paint zp = stroke(0xCCFF8A00, 13 * dp);
        Paint zc = stroke(0xFFFFD000, 3 * dp);
        zc.setPathEffect(new DashPathEffect(new float[] { 6 * dp, 6 * dp }, 0));
        for (CarDrive.Zone z : d.zones) {
            if (z.lat.length < 2 || (d.located() && z.endM < d.along)) continue;
            Path p = path(z.lat, z.lon, ax, ay, n, c0);
            c.drawPath(p, zp);
            c.drawPath(p, zc);
        }
        Paint tp = new Paint(Paint.ANTI_ALIAS_FLAG);
        Paint tt = new Paint(Paint.ANTI_ALIAS_FLAG);
        tt.setColor(0xFFFFFFFF);
        tt.setTypeface(Typeface.DEFAULT_BOLD);
        tt.setTextAlign(Paint.Align.CENTER);
        tt.setTextSize(13 * dp);
        for (CarDrive.Traffic t : d.traffic) {
            if (d.located() && t.atM >= 0 && t.atM < d.along - 50) continue;
            float[] q = screen(t.lat, t.lon, ax, ay, n, c0);
            tp.setColor(0xFFFFFFFF);
            c.drawCircle(q[0], q[1], 11 * dp, tp);
            tp.setColor(t.severity >= 3 ? 0xFFD92D20 : t.severity == 2 ? 0xFFF97316 : 0xFFEAB308);
            c.drawCircle(q[0], q[1], 9 * dp, tp);
            c.drawText("!", q[0], q[1] + 4.5f * dp, tt);
        }
    }

    private void drawMe(Canvas c, Location f, float ax, float ay) {
        double n = worldN();
        double[] c0 = worldPx(centerLat, centerLon, n);
        float[] q = screen(f.getLatitude(), f.getLongitude(), ax, ay, n, c0);
        float dp = dpi / 160f;
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        boolean heading = f.hasBearing() && f.hasSpeed() && f.getSpeed() > 1.5f;
        if (heading) {
            c.save();
            c.rotate(f.getBearing(), q[0], q[1]);
            Path arrow = new Path();
            float r = 15 * dp;
            arrow.moveTo(q[0], q[1] - r);
            arrow.lineTo(q[0] + r * 0.75f, q[1] + r * 0.8f);
            arrow.lineTo(q[0], q[1] + r * 0.4f);
            arrow.lineTo(q[0] - r * 0.75f, q[1] + r * 0.8f);
            arrow.close();
            p.setColor(0xFFFFFFFF);
            p.setStyle(Paint.Style.STROKE);
            p.setStrokeWidth(4 * dp);
            p.setStrokeJoin(Paint.Join.ROUND);
            c.drawPath(arrow, p);
            p.setStyle(Paint.Style.FILL);
            p.setColor(0xFF1A5CFF);
            c.drawPath(arrow, p);
            c.restore();
        } else {
            p.setColor(0x331A5CFF);
            c.drawCircle(q[0], q[1], 22 * dp, p);
            p.setColor(0xFFFFFFFF);
            c.drawCircle(q[0], q[1], 10 * dp, p);
            p.setColor(0xFF1A5CFF);
            c.drawCircle(q[0], q[1], 7.5f * dp, p);
        }
    }

    /** Bandeau de zone de contrôle et mention de la source du fond de carte. */
    private void drawOverlay(Canvas c, Rect a) {
        float dp = dpi / 160f;
        Paint t = new Paint(Paint.ANTI_ALIAS_FLAG);
        t.setTextSize(10 * dp);
        t.setColor(dark ? 0xAAFFFFFF : 0xAA000000);
        t.setTextAlign(Paint.Align.RIGHT);
        c.drawText("© IGN Plan · WestGo", a.right - 6 * dp, a.bottom - 6 * dp, t);

        CarDrive d = CarHub.drive;
        CarDrive.Zone z = d == null ? null : d.zoneAhead(0);
        if (z == null || z.startM > d.along) return;
        String label = "⚠ " + z.label + (z.speed > 0 ? " · " + z.speed + " km/h" : "");
        t.setTextAlign(Paint.Align.LEFT);
        t.setTypeface(Typeface.DEFAULT_BOLD);
        t.setTextSize(16 * dp);
        t.setColor(0xFF1B1F24);
        float w = t.measureText(label);
        Rect b = stable != null && !stable.isEmpty() ? stable : a;
        float x = Math.max(a.left, b.left) + 8 * dp, y = Math.max(a.top, b.top) + 8 * dp;
        Paint bg = new Paint(Paint.ANTI_ALIAS_FLAG);
        bg.setColor(0xFFFFB020);
        c.drawRoundRect(new RectF(x, y, x + w + 20 * dp, y + 30 * dp), 8 * dp, 8 * dp, bg);
        c.drawText(label, x + 10 * dp, y + 21 * dp, t);
    }

    private Path path(double[] la, double[] lo, float ax, float ay, double n, double[] c0) {
        Path p = new Path();
        for (int k = 0; k < la.length; k++) {
            float[] q = screen(la[k], lo[k], ax, ay, n, c0);
            if (k == 0) p.moveTo(q[0], q[1]);
            else p.lineTo(q[0], q[1]);
        }
        return p;
    }

    private static Paint stroke(int color, float w) {
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        p.setStyle(Paint.Style.STROKE);
        p.setStrokeCap(Paint.Cap.ROUND);
        p.setStrokeJoin(Paint.Join.ROUND);
        p.setStrokeWidth(w);
        p.setColor(color);
        return p;
    }

    /** Mode nuit : couleurs inversées puis désaturées (les routes restent lisibles, le fond devient sombre). */
    private static final ColorMatrixColorFilter DARK;

    static {
        ColorMatrix inv = new ColorMatrix(new float[] {
            -1, 0, 0, 0, 255,
            0, -1, 0, 0, 255,
            0, 0, -1, 0, 255,
            0, 0, 0, 1, 0,
        });
        ColorMatrix sat = new ColorMatrix();
        sat.setSaturation(0.35f);
        ColorMatrix dim = new ColorMatrix();
        dim.setScale(0.8f, 0.82f, 0.88f, 1);
        inv.postConcat(sat);
        inv.postConcat(dim);
        DARK = new ColorMatrixColorFilter(inv);
    }

    // ---------------------------------------------------------------- tuiles

    private Bitmap tile(int z, int x, int y, boolean fetch) {
        String key = z + "/" + x + "/" + y;
        Bitmap b = cache.get(key);
        if (b != null || !fetch) return b;
        Long since = pending.get(key);
        long now = System.currentTimeMillis();
        if (since != null && now - since < 30000) return null; // en cours, ou échec récent
        pending.put(key, now);
        try {
            pool.execute(() -> load(key, z, x, y));
        } catch (Exception ignored) {
            // carte fermée
        }
        return null;
    }

    private void load(String key, int z, int x, int y) {
        File f = new File(diskDir, z + "_" + x + "_" + y + ".png");
        Bitmap b = null;
        try {
            if (f.exists() && System.currentTimeMillis() - f.lastModified() < DISK_MAX_AGE_MS) {
                try (InputStream in = new FileInputStream(f)) {
                    b = BitmapFactory.decodeStream(in);
                }
            }
            if (b == null) {
                HttpURLConnection con = (HttpURLConnection) new URL(String.format(java.util.Locale.ROOT, TILE_URL, z, y, x)).openConnection();
                con.setConnectTimeout(8000);
                con.setReadTimeout(10000);
                con.setRequestProperty("User-Agent", "WestGo-AndroidAuto");
                try {
                    if (con.getResponseCode() == 200) {
                        byte[] data = readAll(con.getInputStream());
                        b = BitmapFactory.decodeByteArray(data, 0, data.length);
                        if (b != null) {
                            diskDir.mkdirs();
                            try (FileOutputStream out = new FileOutputStream(f)) {
                                out.write(data);
                            }
                        }
                    }
                } finally {
                    con.disconnect();
                }
            }
        } catch (Exception e) {
            Log.d(TAG, "Tuile " + key + " indisponible : " + e);
        }
        final Bitmap done = b;
        main.post(() -> {
            if (closed) return;
            if (done != null) {
                cache.put(key, done);
                pending.remove(key);
                requestDraw();
            }
        });
    }

    private static byte[] readAll(InputStream in) throws java.io.IOException {
        try (InputStream is = in; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[16384];
            int r;
            while ((r = is.read(buf)) > 0) out.write(buf, 0, r);
            return out.toByteArray();
        }
    }

    /** Garde le cache disque sous ~3000 tuiles (les plus anciennes partent). */
    private void pruneDisk() {
        File[] files = diskDir.listFiles();
        if (files == null || files.length < 3000) return;
        java.util.Arrays.sort(files, (p, q) -> Long.compare(p.lastModified(), q.lastModified()));
        for (int k = 0; k < files.length - 2000; k++) files[k].delete();
    }
}
