import { useEffect, useRef, useState } from 'react';

type Props = {
  label: string;
  hint?: string;
  /** Nilai yang dianggap benar. Kosong = terima apa pun. */
  expected?: (string | null | undefined)[];
  onValid: (value: string) => void;
  autoFocus?: boolean;
};

type DetectorLike = { detect: (source: CanvasImageSource) => Promise<{ rawValue: string }[]> };
type DetectorCtor = new (opts: { formats: string[] }) => DetectorLike;

const norm = (v: string) => v.trim().toUpperCase();

/**
 * Input scan: kamera (BarcodeDetector) + fallback ketik manual.
 * Scan yang tidak cocok ditolak di klien supaya operator tidak memproses barang salah.
 */
export function ScanField({ label, hint, expected, onValid, autoFocus }: Props) {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [camera, setCamera] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const allowed = Array.from(
    new Set((expected ?? []).filter((v): v is string => Boolean(v)).map(norm)),
  );

  function submit(raw: string) {
    const v = raw.trim();
    if (!v) {
      setError('Kode masih kosong');
      return;
    }
    if (allowed.length > 0 && !allowed.includes(norm(v))) {
      setError(`Tidak cocok. Yang diharapkan: ${allowed.join(' / ')}`);
      return;
    }
    setError(null);
    setValue('');
    onValid(v);
  }

  async function startCamera() {
    setCameraError(null);
    const Ctor = (window as unknown as { BarcodeDetector?: DetectorCtor }).BarcodeDetector;
    if (!Ctor) {
      setCameraError('Perangkat/browser ini tidak mendukung scan kamera. Ketik kode secara manual.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
        audio: false,
      });
      streamRef.current = stream;
      setCamera(true);
      const detector = new Ctor({
        formats: ['code_128', 'code_39', 'ean_13', 'ean_8', 'qr_code', 'data_matrix', 'itf'],
      });
      requestAnimationFrame(() => {
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        void video.play();

        const tick = async () => {
          if (!streamRef.current) return;
          if (video.readyState === video.HAVE_ENOUGH_DATA) {
            try {
              const found = await detector.detect(video);
              if (found.length > 0 && found[0]?.rawValue) {
                const code = found[0].rawValue;
                stopCamera();
                submit(code);
                return;
              }
            } catch {
              /* frame belum siap, lanjut */
            }
          }
          requestAnimationFrame(() => void tick());
        };
        requestAnimationFrame(() => void tick());
      });
    } catch (err) {
      setCameraError(`Kamera tidak bisa dibuka: ${(err as Error).message}`);
    }
  }

  function stopCamera() {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setCamera(false);
  }

  useEffect(() => stopCamera, []);
  useEffect(() => {
    if (autoFocus) inputRef.current?.focus();
  }, [autoFocus]);

  return (
    <div className={`scan ${error ? 'scan--error' : ''}`}>
      <div className="scan__label">{label}</div>
      {hint && <div className="scan__hint">{hint}</div>}

      <form
        className="scan__row"
        onSubmit={(e) => {
          e.preventDefault();
          submit(value);
        }}
      >
        <input
          ref={inputRef}
          className="scan__input"
          value={value}
          placeholder="Scan atau ketik kode"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          onChange={(e) => {
            setValue(e.target.value);
            setError(null);
          }}
        />
        <button className="btn btn--primary" type="submit">
          OK
        </button>
      </form>

      {!camera ? (
        <button className="btn btn--ghost" type="button" onClick={() => void startCamera()}>
          Buka kamera
        </button>
      ) : (
        <div className="scan__camera">
          <video ref={videoRef} muted playsInline />
          <button className="btn btn--ghost" type="button" onClick={stopCamera}>
            Tutup kamera
          </button>
        </div>
      )}

      {cameraError && <div className="scan__warn">{cameraError}</div>}
      {error && <div className="scan__error">{error}</div>}
      {allowed.length > 0 && <div className="scan__expected">Harus: {allowed.join(' / ')}</div>}
    </div>
  );
}
