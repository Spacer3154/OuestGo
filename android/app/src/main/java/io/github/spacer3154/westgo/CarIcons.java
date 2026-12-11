package io.github.spacer3154.westgo;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.graphics.Typeface;
import androidx.car.app.model.CarIcon;
import androidx.car.app.navigation.model.Maneuver;
import androidx.core.graphics.drawable.IconCompat;

/** Icônes dessinées pour Android Auto : flèches de manœuvre et pastilles de ligne. */
final class CarIcons {

    private CarIcons() {}

    private static final int S = 128;

    private static CarIcon of(Bitmap b) {
        return new CarIcon.Builder(IconCompat.createWithBitmap(b)).build();
    }

    /** Manœuvre de la voiture (type et icône) à partir du format OSRM. */
    static Maneuver maneuver(CarDrive.Man m) {
        int type = type(m);
        Maneuver.Builder b = new Maneuver.Builder(type).setIcon(of(arrow(m)));
        if (type == Maneuver.TYPE_ROUNDABOUT_ENTER_AND_EXIT_CCW) b.setRoundaboutExitNumber(Math.max(1, m.exit));
        return b.build();
    }

    private static int type(CarDrive.Man m) {
        String mod = m.modifier == null ? "" : m.modifier;
        boolean left = mod.contains("left");
        boolean right = mod.contains("right");
        switch (m.type) {
            case "depart":
                return Maneuver.TYPE_DEPART;
            case "arrive":
                return left ? Maneuver.TYPE_DESTINATION_LEFT : right ? Maneuver.TYPE_DESTINATION_RIGHT : Maneuver.TYPE_DESTINATION;
            case "roundabout":
            case "rotary":
                // en France on tourne dans le sens inverse des aiguilles d'une montre
                return m.exit > 0 ? Maneuver.TYPE_ROUNDABOUT_ENTER_AND_EXIT_CCW : Maneuver.TYPE_ROUNDABOUT_ENTER_CCW;
            case "merge":
                return left ? Maneuver.TYPE_MERGE_LEFT : right ? Maneuver.TYPE_MERGE_RIGHT : Maneuver.TYPE_MERGE_SIDE_UNSPECIFIED;
            case "on ramp":
                return left ? Maneuver.TYPE_ON_RAMP_NORMAL_LEFT : Maneuver.TYPE_ON_RAMP_NORMAL_RIGHT;
            case "off ramp":
                return left ? Maneuver.TYPE_OFF_RAMP_NORMAL_LEFT : Maneuver.TYPE_OFF_RAMP_NORMAL_RIGHT;
            case "fork":
                return left ? Maneuver.TYPE_FORK_LEFT : right ? Maneuver.TYPE_FORK_RIGHT : Maneuver.TYPE_STRAIGHT;
            case "new name":
                return Maneuver.TYPE_NAME_CHANGE;
            default:
                switch (mod) {
                    case "uturn":
                        return Maneuver.TYPE_U_TURN_LEFT;
                    case "sharp left":
                        return Maneuver.TYPE_TURN_SHARP_LEFT;
                    case "sharp right":
                        return Maneuver.TYPE_TURN_SHARP_RIGHT;
                    case "slight left":
                        return "continue".equals(m.type) ? Maneuver.TYPE_KEEP_LEFT : Maneuver.TYPE_TURN_SLIGHT_LEFT;
                    case "slight right":
                        return "continue".equals(m.type) ? Maneuver.TYPE_KEEP_RIGHT : Maneuver.TYPE_TURN_SLIGHT_RIGHT;
                    case "left":
                        return Maneuver.TYPE_TURN_NORMAL_LEFT;
                    case "right":
                        return Maneuver.TYPE_TURN_NORMAL_RIGHT;
                    default:
                        return Maneuver.TYPE_STRAIGHT;
                }
        }
    }

    /** Angle de la flèche en degrés (0 : tout droit, négatif : à gauche). */
    private static float angle(String mod) {
        if (mod == null) return 0;
        switch (mod) {
            case "slight left": return -40;
            case "slight right": return 40;
            case "left": return -90;
            case "right": return 90;
            case "sharp left": return -135;
            case "sharp right": return 135;
            default: return 0;
        }
    }

    static Bitmap arrow(CarDrive.Man m) {
        Bitmap b = Bitmap.createBitmap(S, S, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(b);
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        p.setColor(0xFFFFFFFF);
        p.setStyle(Paint.Style.STROKE);
        p.setStrokeWidth(14);
        p.setStrokeCap(Paint.Cap.ROUND);
        p.setStrokeJoin(Paint.Join.ROUND);
        Paint fill = new Paint(Paint.ANTI_ALIAS_FLAG);
        fill.setColor(0xFFFFFFFF);
        String type = m.type == null ? "" : m.type;

        if ("arrive".equals(type)) {
            // drapeau à damier simplifié
            c.drawLine(40, 112, 40, 18, p);
            Path flag = new Path();
            flag.moveTo(40, 20);
            flag.lineTo(100, 36);
            flag.lineTo(40, 60);
            flag.close();
            c.drawPath(flag, fill);
            return b;
        }
        if ("roundabout".equals(type) || "rotary".equals(type)) {
            float cx = 64, cy = 60, r = 24;
            c.drawLine(cx, 118, cx, cy + r, p);
            c.drawCircle(cx, cy, r, p);
            // sortie : angle selon la direction (droite par défaut pour la 1re sortie)
            float a = m.modifier != null && !m.modifier.isEmpty() ? angle(m.modifier) : (m.exit <= 1 ? 90 : m.exit == 2 ? 0 : -90);
            double rad = Math.toRadians(a);
            float sx = cx + (float) (Math.sin(rad) * r), sy = cy - (float) (Math.cos(rad) * r);
            float ex = cx + (float) (Math.sin(rad) * (r + 30)), ey = cy - (float) (Math.cos(rad) * (r + 30));
            c.drawLine(sx, sy, ex, ey, p);
            head(c, fill, ex, ey, a);
            return b;
        }
        if ("uturn".equals(m.modifier)) {
            Path u = new Path();
            u.moveTo(84, 116);
            u.lineTo(84, 50);
            u.arcTo(new RectF(44, 26, 84, 66), 0, -180, false);
            u.lineTo(44, 80);
            c.drawPath(u, p);
            head(c, fill, 44, 92, 180);
            return b;
        }
        float a = angle(m.modifier);
        if ("depart".equals(type) || "new name".equals(type)) a = 0;
        float jx = 64, jy = 64;
        c.drawLine(64, 118, jx, jy, p);
        double rad = Math.toRadians(a);
        float len = a == 0 ? 36 : 40;
        float ex = jx + (float) (Math.sin(rad) * len), ey = jy - (float) (Math.cos(rad) * len);
        c.drawLine(jx, jy, ex, ey, p);
        head(c, fill, ex, ey, a);
        return b;
    }

    /** Pointe de flèche en (x, y), orientée selon l'angle (0 : vers le haut). */
    private static void head(Canvas c, Paint fill, float x, float y, float a) {
        c.save();
        c.rotate(a, x, y);
        Path h = new Path();
        h.moveTo(x, y - 22);
        h.lineTo(x + 20, y + 4);
        h.lineTo(x - 20, y + 4);
        h.close();
        c.drawPath(h, fill);
        c.restore();
    }

    /** Pastille de la ligne (numéro sur la couleur du réseau), ou émoji de l'étape. */
    static CarIcon badge(GuidanceService.Look l) {
        Bitmap bmp = Bitmap.createBitmap(S, S, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(bmp);
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        if (l != null && l.badge != null && !l.badge.isEmpty()) {
            p.setColor(l.badgeColor);
            c.drawRoundRect(new RectF(0, S * 0.12f, S, S * 0.88f), S * 0.2f, S * 0.2f, p);
            p.setColor(l.badgeText);
            p.setTypeface(Typeface.create(Typeface.DEFAULT, Typeface.BOLD));
            p.setTextAlign(Paint.Align.CENTER);
            p.setTextSize(S * (l.badge.length() <= 2 ? 0.5f : l.badge.length() <= 3 ? 0.4f : 0.3f));
            Paint.FontMetrics fm = p.getFontMetrics();
            c.drawText(l.badge, S / 2f, S / 2f - (fm.ascent + fm.descent) / 2f, p);
        } else {
            p.setTextAlign(Paint.Align.CENTER);
            p.setTextSize(S * 0.72f);
            Paint.FontMetrics fm = p.getFontMetrics();
            String icon = l == null || l.icon == null || l.icon.isEmpty() ? "🧭" : l.icon;
            c.drawText(icon, S / 2f, S / 2f - (fm.ascent + fm.descent) / 2f, p);
        }
        return of(bmp);
    }

    /** Petite icône de zone de contrôle (triangle d'avertissement) pour les alertes. */
    static CarIcon warning() {
        Bitmap b = Bitmap.createBitmap(S, S, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(b);
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        p.setColor(0xFFFFB020);
        Path t = new Path();
        t.moveTo(64, 10);
        t.lineTo(122, 114);
        t.lineTo(6, 114);
        t.close();
        c.drawPath(t, p);
        p.setColor(0xFF1B1F24);
        p.setTypeface(Typeface.DEFAULT_BOLD);
        p.setTextAlign(Paint.Align.CENTER);
        p.setTextSize(72);
        c.drawText("!", 64, 104, p);
        return of(b);
    }
}
