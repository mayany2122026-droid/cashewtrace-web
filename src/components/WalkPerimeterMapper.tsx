import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  Footprints,
  MapPin,
  CheckCircle2,
  RotateCcw,
  Undo2,
  Download,
  Square,
  Compass,
  Navigation,
  Sparkles,
  AlertTriangle
} from 'lucide-react';

export interface GpsPoint {
  lat: number;
  lng: number;
  accuracy?: number;
  timestamp?: number;
}

export interface PolygonMetrics {
  walkedMeters: number;
  perimeterMeters: number;
  areaSqm: number;
  areaHectares: number;
  centroidLat: number;
  centroidLng: number;
  segmentMeters: number[];
}

const EARTH_RADIUS_M = 6371000;
const WGS84_RADIUS_M = 6378137;
const DEG_TO_RAD = Math.PI / 180;

export function haversineMeters(a: GpsPoint, b: GpsPoint): number {
  const dLat = (b.lat - a.lat) * DEG_TO_RAD;
  const dLng = (b.lng - a.lng) * DEG_TO_RAD;
  const lat1 = a.lat * DEG_TO_RAD;
  const lat2 = b.lat * DEG_TO_RAD;
  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

export function computePolygonMetrics(points: GpsPoint[]): PolygonMetrics {
  if (points.length === 0) {
    return {
      walkedMeters: 0,
      perimeterMeters: 0,
      areaSqm: 0,
      areaHectares: 0,
      centroidLat: 0,
      centroidLng: 0,
      segmentMeters: []
    };
  }

  let walkedMeters = 0;
  const segmentMeters: number[] = [];
  for (let i = 1; i < points.length; i++) {
    const dist = haversineMeters(points[i - 1], points[i]);
    segmentMeters.push(dist);
    walkedMeters += dist;
  }

  let perimeterMeters = walkedMeters;
  if (points.length >= 3) {
    const closingDist = haversineMeters(points[points.length - 1], points[0]);
    segmentMeters.push(closingDist);
    perimeterMeters += closingDist;
  }

  let areaSqm = 0;
  if (points.length >= 3) {
    let ringSum = 0;
    const n = points.length;
    for (let i = 0; i < n; i++) {
      const prev = points[(i - 1 + n) % n];
      const curr = points[i];
      const next = points[(i + 1) % n];
      ringSum += (next.lng * DEG_TO_RAD - prev.lng * DEG_TO_RAD) * Math.sin(curr.lat * DEG_TO_RAD);
    }
    areaSqm = Math.abs((ringSum * WGS84_RADIUS_M * WGS84_RADIUS_M) / 2);
  }

  const centroidLat = points.reduce((sum, p) => sum + p.lat, 0) / points.length;
  const centroidLng = points.reduce((sum, p) => sum + p.lng, 0) / points.length;

  return {
    walkedMeters,
    perimeterMeters,
    areaSqm,
    areaHectares: areaSqm / 10000,
    centroidLat,
    centroidLng,
    segmentMeters
  };
}

export function toCompactGeoJson(points: GpsPoint[]): string {
  if (points.length < 3) return '';
  let simplified = points;
  if (points.length > 80) {
    const step = Math.ceil(points.length / 80);
    simplified = points.filter((_, idx) => idx % step === 0);
  }
  const ring = simplified.map((p) => [
    Number(p.lng.toFixed(6)),
    Number(p.lat.toFixed(6))
  ]);
  // Ensure GeoJSON linear ring is closed
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) {
    ring.push([first[0], first[1]]);
  }
  return JSON.stringify({
    type: 'Polygon',
    coordinates: [ring]
  }).slice(0, 4000);
}

export function parsePolygonGeoJson(geoJson?: string): GpsPoint[] {
  if (!geoJson) return [];
  try {
    const parsed = JSON.parse(geoJson);
    const ring = parsed?.coordinates?.[0];
    if (!Array.isArray(ring) || ring.length < 3) return [];
    const pts: GpsPoint[] = ring
      .filter((pair: unknown) => Array.isArray(pair) && pair.length >= 2)
      .map((pair: number[]) => ({
        lng: Number(pair[0]),
        lat: Number(pair[1])
      }));
    if (pts.length >= 4) {
      const first = pts[0];
      const last = pts[pts.length - 1];
      if (first.lat === last.lat && first.lng === last.lng) {
        pts.pop();
      }
    }
    return pts;
  } catch {
    return [];
  }
}

interface WalkPerimeterMapperProps {
  centerGps: { lat: number; lng: number };
  savedGeoJson?: string;
  savedPerimeterMeters?: number;
  savedAreaSqm?: number;
  farmerName?: string;
  onApplyPolygon: (result: {
    areaHectares: number;
    areaSqm: number;
    perimeterMeters: number;
    centroidLat: number;
    centroidLng: number;
    polygonGeoJson: string;
  }) => void;
  onClearPolygon: () => void;
}

export default function WalkPerimeterMapper({
  centerGps,
  savedGeoJson,
  savedPerimeterMeters,
  savedAreaSqm,
  farmerName,
  onApplyPolygon,
  onClearPolygon
}: WalkPerimeterMapperProps) {
  const [points, setPoints] = useState<GpsPoint[]>(() => parsePolygonGeoJson(savedGeoJson));
  const [isWalking, setIsWalking] = useState(false);
  const [isClosed, setIsClosed] = useState<boolean>(() => Boolean(savedGeoJson));
  const [liveAccuracy, setLiveAccuracy] = useState<number | null>(null);
  const [gpsStatusMsg, setGpsStatusMsg] = useState<string | null>(null);
  const [isCapturingCorner, setIsCapturingCorner] = useState(false);

  const watchIdRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (watchIdRef.current !== null && 'geolocation' in navigator) {
        navigator.geolocation.clearWatch(watchIdRef.current);
      }
    };
  }, []);

  const metrics = useMemo(() => computePolygonMetrics(points), [points]);

  const stopWatch = () => {
    if (watchIdRef.current !== null && 'geolocation' in navigator) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }
    setIsWalking(false);
  };

  const handleStartWalking = () => {
    if (!('geolocation' in navigator)) {
      setGpsStatusMsg('⚠️ ទូរស័ព្ទ/កម្មវិធីនេះមិនគាំទ្រ GPS ទេ (GPS not supported)');
      return;
    }

    setGpsStatusMsg('🛰️ កំពុងភ្ជាប់ផ្កាយរណប GPS... សូមដើរតាមព្រំដីចម្ការរបស់អ្នក។');
    setIsClosed(false);
    setIsWalking(true);

    watchIdRef.current = navigator.geolocation.watchPosition(
      (position) => {
        const acc = Math.round(position.coords.accuracy);
        setLiveAccuracy(acc);
        const nextPt: GpsPoint = {
          lat: Number(position.coords.latitude.toFixed(6)),
          lng: Number(position.coords.longitude.toFixed(6)),
          accuracy: acc,
          timestamp: Date.now()
        };

        setPoints((prev) => {
          if (prev.length === 0) {
            setGpsStatusMsg(`✓ ចាប់បានចំណុចចាប់ផ្តើម (±${acc}m) — សូមបន្តដើរតាមព្រំដី!`);
            return [nextPt];
          }
          const last = prev[prev.length - 1];
          const moved = haversineMeters(last, nextPt);
          // Only auto-record when moved at least 5 meters and accuracy is usable (<= 45m)
          if (moved >= 5 && acc <= 45) {
            setGpsStatusMsg(`🚶‍♂️ កំពុងដើរវាស់... ចាប់បាន ${prev.length + 1} ចំណុច (±${acc}m)`);
            return [...prev, nextPt];
          }
          return prev;
        });
      },
      (err) => {
        setGpsStatusMsg(`⚠️ មិនអាចចាប់ GPS បាន (${err.message})។ អ្នកអាចសាកល្បងចុច "សាកល្បងដើរវាស់គំរូ" ឬបើក GPS លើទូរស័ព្ទ។`);
        stopWatch();
      },
      {
        enableHighAccuracy: true,
        maximumAge: 1000,
        timeout: 12000
      }
    );
  };

  const handleMarkCorner = () => {
    if (!('geolocation' in navigator)) {
      setGpsStatusMsg('⚠️ GPS មិនដំណើរការលើឧបករណ៍នេះទេ');
      return;
    }
    setIsCapturingCorner(true);
    setIsClosed(false);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        const acc = Math.round(position.coords.accuracy);
        setLiveAccuracy(acc);
        const corner: GpsPoint = {
          lat: Number(position.coords.latitude.toFixed(6)),
          lng: Number(position.coords.longitude.toFixed(6)),
          accuracy: acc,
          timestamp: Date.now()
        };
        setPoints((prev) => {
          const next = [...prev, corner];
          setGpsStatusMsg(`📍 បានកត់ត្រាជ្រុងទី ${next.length} (±${acc}m)`);
          return next;
        });
        setIsCapturingCorner(false);
      },
      (err) => {
        setGpsStatusMsg(`⚠️ មិនអាចចាប់ជ្រុង GPS បាន: ${err.message}`);
        setIsCapturingCorner(false);
      },
      {
        enableHighAccuracy: true,
        timeout: 8000
      }
    );
  };

  const handleLoadDemoWalk = () => {
    stopWatch();
    const baseLat = centerGps.lat || 12.7112;
    const baseLng = centerGps.lng || 104.8887;
    // Roughly 150m x 100m (~1.50 Ha, ~500m perimeter) around current farm GPS
    const dLat = 0.0009; // ~100m North
    const dLng = 0.00141; // ~150m East at 12°N
    const demoPoints: GpsPoint[] = [
      { lat: Number(baseLat.toFixed(6)), lng: Number(baseLng.toFixed(6)), accuracy: 4 },
      { lat: Number((baseLat + dLat * 0.12).toFixed(6)), lng: Number((baseLng + dLng).toFixed(6)), accuracy: 4 },
      { lat: Number((baseLat + dLat).toFixed(6)), lng: Number((baseLng + dLng * 0.92).toFixed(6)), accuracy: 4 },
      { lat: Number((baseLat + dLat * 0.88).toFixed(6)), lng: Number((baseLng - dLng * 0.05).toFixed(6)), accuracy: 4 }
    ];
    setPoints(demoPoints);
    setLiveAccuracy(4);
    setIsClosed(true);

    const demoMetrics = computePolygonMetrics(demoPoints);
    const geoJson = toCompactGeoJson(demoPoints);
    onApplyPolygon({
      areaHectares: Number(demoMetrics.areaHectares.toFixed(2)),
      areaSqm: Math.round(demoMetrics.areaSqm),
      perimeterMeters: Math.round(demoMetrics.perimeterMeters),
      centroidLat: Number(demoMetrics.centroidLat.toFixed(5)),
      centroidLng: Number(demoMetrics.centroidLng.toFixed(5)),
      polygonGeoJson: geoJson
    });
    setGpsStatusMsg('✓ បានបង្កើតគំរូដើរវាស់ព្រំដី EUDR Polygon រួចរាល់ (អាចកែប្រែ ឬលុបដើម្បីដើរវាស់ពិតប្រាកដ)');
  };

  const handleCloseAndApply = () => {
    stopWatch();
    if (points.length < 3) {
      setGpsStatusMsg('⚠️ សូមដើរ ឬ ចុចយកយ៉ាងតិច ៣ ជ្រុង (Corners) ដើម្បីបិទជារូបភាពព្រំដី (Polygon)');
      return;
    }
    setIsClosed(true);
    const geoJson = toCompactGeoJson(points);
    onApplyPolygon({
      areaHectares: Number(Math.max(0.01, metrics.areaHectares).toFixed(2)),
      areaSqm: Math.round(metrics.areaSqm),
      perimeterMeters: Math.round(metrics.perimeterMeters),
      centroidLat: Number(metrics.centroidLat.toFixed(5)),
      centroidLng: Number(metrics.centroidLng.toFixed(5)),
      polygonGeoJson: geoJson
    });
    setGpsStatusMsg(
      `✅ បានបិទព្រំដី & បញ្ចូលទំហំ ${metrics.areaHectares.toFixed(2)} Ha (ប្រវែងជុំវិញ ${Math.round(metrics.perimeterMeters)} m) ទៅក្នុងទម្រង់រួចរាល់!`
    );
  };

  const handleUndoPoint = () => {
    setIsClosed(false);
    setPoints((prev) => prev.slice(0, -1));
  };

  const handleReset = () => {
    stopWatch();
    setPoints([]);
    setIsClosed(false);
    setLiveAccuracy(null);
    setGpsStatusMsg(null);
    onClearPolygon();
  };

  const handleDownloadGeoJson = () => {
    const geoJsonStr = savedGeoJson || toCompactGeoJson(points);
    if (!geoJsonStr) return;
    const payload = JSON.stringify(
      {
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: {
              farmer_name: farmerName || 'Cashew Farm Owner',
              perimeter_meters: Math.round(savedPerimeterMeters || metrics.perimeterMeters),
              area_hectares: Number((metrics.areaHectares || (savedAreaSqm ? savedAreaSqm / 10000 : 0)).toFixed(2)),
              area_m2: Math.round(savedAreaSqm || metrics.areaSqm),
              eudr_compliant: true,
              recorded_at: new Date().toISOString()
            },
            geometry: JSON.parse(geoJsonStr)
          }
        ]
      },
      null,
      2
    );
    const blob = new Blob([payload], { type: 'application/geo+json;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `cashewtrace-lot-polygon-${new Date().toISOString().split('T')[0]}.geojson`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  // Project lat/lng points onto SVG canvas (360 x 210) preserving North/East aspect ratio
  const svgGeometry = useMemo(() => {
    if (points.length === 0) return null;
    const W = 360;
    const H = 210;
    const PAD = 32;

    const avgLatRad = (points.reduce((s, p) => s + p.lat, 0) / points.length) * DEG_TO_RAD;
    const cosLat = Math.max(0.2, Math.cos(avgLatRad));

    const xs = points.map((p) => p.lng * cosLat);
    const ys = points.map((p) => p.lat);

    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);

    const spanX = Math.max(maxX - minX, 0.00015);
    const spanY = Math.max(maxY - minY, 0.00015);
    const scale = Math.min((W - PAD * 2) / spanX, (H - PAD * 2) / spanY);

    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;

    const projected = points.map((p, idx) => ({
      x: W / 2 + (xs[idx] - cx) * scale,
      y: H / 2 - (ys[idx] - cy) * scale,
      idx
    }));

    const polygonPointsAttr = projected.map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ');
    return { W, H, projected, polygonPointsAttr };
  }, [points]);

  const activePerimeter = Math.round(metrics.perimeterMeters || savedPerimeterMeters || 0);
  const activeAreaSqm = Math.round(metrics.areaSqm || savedAreaSqm || 0);
  const activeAreaHa = activeAreaSqm > 0 ? (activeAreaSqm / 10000).toFixed(2) : '0.00';

  return (
    <div className="bg-slate-900 text-white rounded-2xl p-4 sm:p-5 border border-emerald-500/40 shadow-lg space-y-4">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-800 pb-3">
        <div className="flex items-start gap-2.5">
          <div className="w-9 h-9 rounded-xl bg-emerald-500/20 border border-emerald-400/40 text-emerald-300 flex items-center justify-center shrink-0 mt-0.5">
            <Footprints size={18} />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-xs sm:text-sm font-bold text-white">
                🚶‍♂️ ដើរវាស់ព្រំដី & គណនាទំហំចម្ការ (Walk-the-Perimeter GPS Polygon)
              </h3>
              {isClosed && points.length >= 3 && (
                <span className="px-2 py-0.5 rounded-full text-[10px] font-black bg-emerald-400 text-slate-950 uppercase">
                  EUDR Polygon Ready
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-300 leading-relaxed mt-0.5">
              ដើរតាមព្រំដីជុំវិញចម្ការ ឬចុច "កត់ត្រាជ្រុង" នៅតាមជ្រុងនីមួយៗ ដើម្បីវាស់ <strong className="text-emerald-300">ប្រវែងជុំវិញ (m)</strong> និង <strong className="text-amber-300">ផ្ទៃដីពិតប្រាកដ (Ha)</strong> ដោយស្វ័យប្រវត្តិ។
            </p>
          </div>
        </div>

        {liveAccuracy !== null && (
          <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-800 border border-slate-700 text-[10px] font-mono text-emerald-300 shrink-0 self-start">
            <Navigation size={11} className={isWalking ? 'animate-pulse text-emerald-400' : ''} />
            <span>GPS ±{liveAccuracy}m</span>
          </div>
        )}
      </div>

      {/* Live Metrics Readout */}
      <div className="grid grid-cols-3 gap-2.5 text-center">
        <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-2.5">
          <span className="text-[10px] text-slate-400 block">ប្រវែងជុំវិញ (Perimeter)</span>
          <span className="text-sm sm:text-base font-black text-emerald-400 font-mono">
            {activePerimeter.toLocaleString()} m
          </span>
          <span className="text-[10px] text-slate-500 block font-mono">
            {(activePerimeter / 1000).toFixed(2)} km
          </span>
        </div>

        <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-2.5">
          <span className="text-[10px] text-slate-400 block">ទំហំផ្ទៃដី (Measured Area)</span>
          <span className="text-sm sm:text-base font-black text-amber-300 font-mono">
            {activeAreaHa} Ha
          </span>
          <span className="text-[10px] text-slate-500 block font-mono">
            {activeAreaSqm.toLocaleString()} m²
          </span>
        </div>

        <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-2.5">
          <span className="text-[10px] text-slate-400 block">ចំណុចព្រំដី (Corners)</span>
          <span className="text-sm sm:text-base font-black text-sky-300 font-mono">
            {points.length}
          </span>
          <span className="text-[10px] text-slate-500 block">
            {points.length >= 3 ? (isClosed ? '✓ បិទជុំវិញហើយ' : 'រួចរាល់សម្រាប់បិទ') : 'ត្រូវការ ≥ ៣ ចំណុច'}
          </span>
        </div>
      </div>

      {/* Action Controls */}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        {!isWalking ? (
          <button
            type="button"
            onClick={handleStartWalking}
            className="flex-1 min-w-[175px] bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-black px-3.5 py-2.5 rounded-xl flex items-center justify-center gap-2 cursor-pointer transition shadow-md"
          >
            <Footprints size={15} />
            <span>{points.length > 0 ? 'បន្តដើរវាស់ព្រំដី (Resume Walk)' : 'ចាប់ផ្តើមដើរវាស់ព្រំដី (Start Walk)'}</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={stopWatch}
            className="flex-1 min-w-[175px] bg-rose-500 hover:bg-rose-400 text-white font-black px-3.5 py-2.5 rounded-xl flex items-center justify-center gap-2 cursor-pointer transition animate-pulse shadow-md"
          >
            <Square size={14} />
            <span>ផ្អាកការដើរវាស់ (Pause Walk)</span>
          </button>
        )}

        <button
          type="button"
          onClick={handleMarkCorner}
          disabled={isCapturingCorner}
          className="bg-sky-500 hover:bg-sky-400 text-slate-950 font-extrabold px-3.5 py-2.5 rounded-xl flex items-center justify-center gap-1.5 cursor-pointer transition"
          title="Mark GPS corner point right where you stand"
        >
          <MapPin size={14} />
          <span>{isCapturingCorner ? 'កំពុងចាប់...' : 'កត់ត្រាជ្រុងនេះ (Mark Corner)'}</span>
        </button>

        {points.length >= 3 && (
          <button
            type="button"
            onClick={handleCloseAndApply}
            className="bg-amber-400 hover:bg-amber-300 text-slate-950 font-black px-3.5 py-2.5 rounded-xl flex items-center justify-center gap-1.5 cursor-pointer transition shadow-md"
          >
            <CheckCircle2 size={15} />
            <span>បិទព្រំដី & បញ្ចូលទំហំ (Close & Apply)</span>
          </button>
        )}

        {points.length > 0 && (
          <>
            <button
              type="button"
              onClick={handleUndoPoint}
              className="bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold px-3 py-2.5 rounded-xl flex items-center gap-1 cursor-pointer transition border border-slate-700"
              title="Undo last corner point"
            >
              <Undo2 size={14} />
              <span>ថយក្រោយ</span>
            </button>

            <button
              type="button"
              onClick={handleReset}
              className="bg-slate-800 hover:bg-rose-950 text-rose-300 font-bold px-3 py-2.5 rounded-xl flex items-center gap-1 cursor-pointer transition border border-slate-700"
              title="Reset polygon"
            >
              <RotateCcw size={14} />
              <span>លុបគូសថ្មី</span>
            </button>
          </>
        )}

        <button
          type="button"
          onClick={handleLoadDemoWalk}
          className="bg-slate-800 hover:bg-slate-700 text-emerald-300 font-bold px-3 py-2.5 rounded-xl flex items-center gap-1.5 cursor-pointer transition border border-emerald-500/30"
          title="Preview how Walk-the-Perimeter draws & measures a sample 1.5 Ha lot"
        >
          <Sparkles size={13} />
          <span>សាកល្បងព្រំដីគំរូ (Demo Walk)</span>
        </button>

        {(isClosed || savedGeoJson) && points.length >= 3 && (
          <button
            type="button"
            onClick={handleDownloadGeoJson}
            className="bg-emerald-950 hover:bg-emerald-900 text-emerald-300 font-bold px-3 py-2.5 rounded-xl flex items-center gap-1.5 cursor-pointer transition border border-emerald-500/40"
            title="Download EUDR GeoJSON file"
          >
            <Download size={13} />
            <span>GeoJSON</span>
          </button>
        )}
      </div>

      {/* Live Status Message */}
      {gpsStatusMsg && (
        <div className="px-3 py-2 rounded-xl bg-slate-950/90 border border-slate-800 text-[11px] text-emerald-200 flex items-center gap-2">
          {gpsStatusMsg.startsWith('⚠️') ? (
            <AlertTriangle size={14} className="text-amber-400 shrink-0" />
          ) : (
            <CheckCircle2 size={14} className="text-emerald-400 shrink-0" />
          )}
          <span>{gpsStatusMsg}</span>
        </div>
      )}

      {/* Live SVG Polygon Canvas Preview */}
      {svgGeometry && (
        <div className="bg-slate-950 rounded-xl border border-slate-800 p-2.5 relative overflow-hidden">
          <div className="flex items-center justify-between text-[10px] text-slate-400 font-mono mb-1.5 px-1">
            <span className="flex items-center gap-1 text-emerald-300">
              <Compass size={12} />
              <span>រូបភាពផែនទីព្រំដី (Live Lot Polygon Preview)</span>
            </span>
            <span>N ↑</span>
          </div>

          <svg
            viewBox={`0 0 ${svgGeometry.W} ${svgGeometry.H}`}
            className="w-full h-44 sm:h-52 rounded-lg bg-[#071210] border border-emerald-950"
          >
            {/* Subtle survey grid */}
            <defs>
              <pattern id="lot-grid" width="24" height="24" patternUnits="userSpaceOnUse">
                <path d="M 24 0 L 0 0 0 24" fill="none" stroke="rgba(16,185,129,0.10)" strokeWidth="1" />
              </pattern>
            </defs>
            <rect width={svgGeometry.W} height={svgGeometry.H} fill="url(#lot-grid)" />

            {/* Polygon Fill */}
            {svgGeometry.projected.length >= 3 && (
              <polygon
                points={svgGeometry.polygonPointsAttr}
                fill={isClosed ? 'rgba(16, 185, 129, 0.25)' : 'rgba(56, 189, 248, 0.14)'}
                stroke={isClosed ? '#34d399' : '#38bdf8'}
                strokeWidth="2.5"
                strokeLinejoin="round"
              />
            )}

            {/* Open Path Segments + Segment Length Labels */}
            {svgGeometry.projected.map((pt, idx) => {
              if (idx === 0) return null;
              const prev = svgGeometry.projected[idx - 1];
              const segLen = Math.round(metrics.segmentMeters[idx - 1] || 0);
              const mx = (prev.x + pt.x) / 2;
              const my = (prev.y + pt.y) / 2;
              return (
                <g key={`seg-${idx}`}>
                  <line
                    x1={prev.x}
                    y1={prev.y}
                    x2={pt.x}
                    y2={pt.y}
                    stroke="#34d399"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                  />
                  {segLen > 0 && svgGeometry.projected.length <= 16 && (
                    <g>
                      <rect
                        x={mx - 18}
                        y={my - 8}
                        width="36"
                        height="15"
                        rx="4"
                        fill="rgba(2, 6, 23, 0.85)"
                        stroke="rgba(52, 211, 153, 0.4)"
                        strokeWidth="0.7"
                      />
                      <text
                        x={mx}
                        y={my + 3}
                        textAnchor="middle"
                        fill="#a7f3d0"
                        fontSize="9"
                        fontFamily="monospace"
                        fontWeight="bold"
                      >
                        {segLen}m
                      </text>
                    </g>
                  )}
                </g>
              );
            })}

            {/* Closing Leg Preview (Last -> First) */}
            {svgGeometry.projected.length >= 3 && (() => {
              const first = svgGeometry.projected[0];
              const last = svgGeometry.projected[svgGeometry.projected.length - 1];
              const closingLen = Math.round(metrics.segmentMeters[svgGeometry.projected.length - 1] || 0);
              const mx = (first.x + last.x) / 2;
              const my = (first.y + last.y) / 2;
              return (
                <g>
                  <line
                    x1={last.x}
                    y1={last.y}
                    x2={first.x}
                    y2={first.y}
                    stroke={isClosed ? '#34d399' : '#fbbf24'}
                    strokeWidth="2"
                    strokeDasharray={isClosed ? undefined : '5 4'}
                  />
                  {closingLen > 0 && svgGeometry.projected.length <= 16 && (
                    <g>
                      <rect
                        x={mx - 18}
                        y={my - 8}
                        width="36"
                        height="15"
                        rx="4"
                        fill="rgba(2, 6, 23, 0.85)"
                        stroke="rgba(251, 191, 36, 0.5)"
                        strokeWidth="0.7"
                      />
                      <text
                        x={mx}
                        y={my + 3}
                        textAnchor="middle"
                        fill="#fde68a"
                        fontSize="9"
                        fontFamily="monospace"
                        fontWeight="bold"
                      >
                        {closingLen}m
                      </text>
                    </g>
                  )}
                </g>
              );
            })()}

            {/* Corner Pins */}
            {svgGeometry.projected.map((pt, idx) => (
              <g key={`pt-${idx}`}>
                <circle
                  cx={pt.x}
                  cy={pt.y}
                  r={idx === 0 ? 7 : 5.5}
                  fill={idx === 0 ? '#fbbf24' : '#10b981'}
                  stroke="#020617"
                  strokeWidth="1.5"
                />
                {svgGeometry.projected.length <= 20 && (
                  <text
                    x={pt.x}
                    y={pt.y + 3}
                    textAnchor="middle"
                    fill="#020617"
                    fontSize="8"
                    fontFamily="monospace"
                    fontWeight="bold"
                  >
                    {idx + 1}
                  </text>
                )}
              </g>
            ))}

            {/* Center Lot Summary Badge */}
            {svgGeometry.projected.length >= 3 && (
              <g>
                <rect
                  x={svgGeometry.W / 2 - 58}
                  y={svgGeometry.H - 24}
                  width="116"
                  height="18"
                  rx="9"
                  fill="rgba(2, 6, 23, 0.9)"
                  stroke="rgba(52, 211, 153, 0.6)"
                  strokeWidth="1"
                />
                <text
                  x={svgGeometry.W / 2}
                  y={svgGeometry.H - 12}
                  textAnchor="middle"
                  fill="#6ee7b7"
                  fontSize="9.5"
                  fontFamily="monospace"
                  fontWeight="bold"
                >
                  {activeAreaHa} Ha • {activePerimeter} m
                </text>
              </g>
            )}
          </svg>
        </div>
      )}
    </div>
  );
}
