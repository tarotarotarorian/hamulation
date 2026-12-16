import React, { useState, useRef, useEffect, useCallback } from "react";

/* ------------------------------------------------------------------
   ハミュレーション — ホワイトニングシミュレーター (Phase 0 / v4)
   - デザイン: ゴールド×アイボリー / 見出しShippori Mincho
   - TOP: ヒーロー(コピー+画像) + 使い方3ステップ + クリニック(ダミー)
   - シミュレーター: 画像アップロード or インカメラ → 歯の色調補正
   - 方式(オフィス/ホーム/セルフ) × 回数 で白さが変化
   - Before/After スライダー + シェードガイド表示
   ------------------------------------------------------------------ */

/* 画像アセット(public/ 直下)。空文字にするとフォールバック表示 */
// 配布パッケージに画像ロゴが含まれていないため、テキストのブランド表記を使う。
// 欠落した画像へのリクエストを避け、ヘッダーのアクセシブルな名称も維持する。
const LOGO_SRC = "";
const HERO_SRC = "/hero.jpg";
const METHOD_ICONS = { office: "/method1.png", home: "/method2.png", self: "/method3.png" };

const C = {
  bg: "#FAF7F1",
  card: "#FFFFFF",
  ink: "#2B241A",
  sub: "#8B8171",
  gold: "#C0913C",
  goldDark: "#A67B2E",
  goldLight: "#E6C87E",
  champagne: "#F7EFDD",
  line: "#EDE5D6",
};

const SERIF = "'Shippori Mincho','Hiragino Mincho ProN',serif";
const FUNNEL_VERSION = "2026-11-v1";

// AFFILIATESには追加せず、医院の推薦順位・予約導線から独立させる。
const WHITE_MEDICAL_CLEAR = {
  offerId: "white-medical-clear",
  name: "ホワイトメディカルクリア",
  href: "https://px.a8.net/svt/ejp?a8mat=4BIGB1+A8JEJU+5PDC+HV7V6",
  pixel: "https://www16.a8.net/0.gif?a8mat=4BIGB1+A8JEJU+5PDC+HV7V6",
  reason: "毎日の歯みがきで着色汚れをケアしたい方へ",
};

/* ------------------------------------------------------------------
   結果画面の利用に応じた医院・料金案内。
   enabled を false にすると、この案内用の計測・タイマー・UIだけを停止し、
   既存の結果カードと下部CTAに戻せる。
   ------------------------------------------------------------------ */
const CLINIC_PROMPT_CONFIG = Object.freeze({
  enabled: true,
  version: "clinic_prompt_v1",
  triggerRule: "t20_i3",
  activeResultSeconds: 20,
  meaningfulInteractions: 3,
  idleDelayMs: 1500,
  storagePrefix: "hm:clinic-prompt",
  originPlacement: "result_engagement_prompt",
});

const promptStorageKey = (name) => `${CLINIC_PROMPT_CONFIG.storagePrefix}:${name}`;
const promptNow = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

// 写真や入力値は保存せず、同一タブでの表示・行動済み状態だけを保持する。
function getPromptSessionValue(name) {
  try {
    return typeof window !== "undefined" ? window.sessionStorage.getItem(promptStorageKey(name)) : null;
  } catch (_) {
    return null;
  }
}

function setPromptSessionValue(name, value = "1") {
  try {
    if (typeof window !== "undefined") window.sessionStorage.setItem(promptStorageKey(name), value);
  } catch (_) {
    // ストレージを使えない環境では、コンポーネント内のrefで同一表示中の重複を防ぐ。
  }
}

/* ファイル入力を視覚的に隠すスタイル。⚠️ display:none にしないこと。
   display:none だと一部端末で label 経由のタップが効かず、写真選択に進めない事故が起きる。 */
const SR_ONLY = {
  position: "absolute", width: 1, height: 1, padding: 0, margin: -1,
  overflow: "hidden", clip: "rect(0,0,0,0)", whiteSpace: "nowrap", border: 0,
};

/* --- GA4イベント送信(gtag未読込時は何もしない) --- */
function track(name, params) {
  if (typeof window !== "undefined" && typeof window.gtag === "function") {
    window.gtag("event", name, params || {});
  }
}

function trackEditorialPolicyClick(placement) {
  const payload = { source_page: "simulator", placement };
  track("editorial_policy_click", payload);
  if (typeof window !== "undefined" && typeof window.clarity === "function") {
    window.clarity("event", "editorial_policy_click");
  }
}

/* ------------------------------------------------------------------
   MediaPipe 口元自動検出(自動+手動微調整のハイブリッド)
   - WASMは public/wasm/ に同梱(外部CDN不要)
   - モデルは public/models/face_landmarker.task があればローカル優先、
     なければGoogle CDNから取得
   - 検出はすべてブラウザ内で実行。画像はサーバーに送信されない
   - 失敗時は従来の手動フローにフォールバック
   ------------------------------------------------------------------ */
const MP_WASM_PATH = "/wasm";
const MP_MODEL_LOCAL = "/models/face_landmarker.task";
const MP_MODEL_CDN = "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";

let visionPromise = null;
function getVision() {
  if (!visionPromise) {
    visionPromise = (async () => {
      const vision = await import("@mediapipe/tasks-vision");
      const fileset = await vision.FilesetResolver.forVisionTasks(MP_WASM_PATH);
      let modelAssetPath = MP_MODEL_CDN;
      try {
        const r = await fetch(MP_MODEL_LOCAL, { method: "HEAD" });
        const len = Number(r.headers.get("content-length") || 0);
        if (r.ok && len > 1000000) modelAssetPath = MP_MODEL_LOCAL; // SPAのHTMLが返るケースを除外
      } catch (_) { /* ローカルなし → CDN */ }
      const opts = (delegate) => ({
        baseOptions: { modelAssetPath, delegate },
        runningMode: "IMAGE",
        numFaces: 1,
        // 顔が画面端で切れた写真でも拾えるよう、しきい値をデフォルト(0.5)より緩和
        minFaceDetectionConfidence: 0.3,
        minFacePresenceConfidence: 0.3,
      });
      let landmarker;
      try {
        landmarker = await vision.FaceLandmarker.createFromOptions(fileset, opts("GPU"));
      } catch (_) {
        landmarker = await vision.FaceLandmarker.createFromOptions(fileset, opts("CPU"));
      }
      const LIP_IDX = [...new Set(vision.FaceLandmarker.FACE_LANDMARKS_LIPS.flatMap((c) => [c.start, c.end]))];
      return { landmarker, LIP_IDX };
    })().catch((e) => {
      visionPromise = null; // 次回リトライできるように
      throw e;
    });
  }
  return visionPromise;
}

/* 唇ランドマークのバウンディングボックス → 口元楕円 {cx, cy, r}(相対座標) */
async function detectMouthRegion(imgEl) {
  const { landmarker, LIP_IDX } = await getVision();
  let pts = (landmarker.detect(imgEl).faceLandmarks || [])[0] || null;
  let mapPoint = (p) => p;
  let padded = false;

  if (!pts) {
    // 顔が画面端で切れている写真(ヒーロー画像的な構図の自撮り等)対策:
    // 周囲に18%の余白を付けて再検出し、座標を元画像系に戻す
    padded = true;
    const w = imgEl.naturalWidth || imgEl.width;
    const h = imgEl.naturalHeight || imgEl.height;
    const pad = 0.18;
    const nw = Math.round(w * (1 + pad * 2));
    const nh = Math.round(h * (1 + pad * 2));
    const c = document.createElement("canvas");
    c.width = nw; c.height = nh;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#9e9e9e";
    ctx.fillRect(0, 0, nw, nh);
    ctx.drawImage(imgEl, Math.round(w * pad), Math.round(h * pad), w, h);
    pts = (landmarker.detect(c).faceLandmarks || [])[0] || null;
    if (pts) {
      mapPoint = (p) => ({ x: (p.x * nw - w * pad) / w, y: (p.y * nh - h * pad) / h });
    }
  }
  if (!pts) return null;

  let minX = 1, maxX = 0, minY = 1, maxY = 0;
  for (const i of LIP_IDX) {
    const raw = pts[i];
    if (!raw) continue;
    const p = mapPoint(raw);
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  if (maxX <= minX || maxY <= minY) return null;
  return {
    cx: Math.max(0.02, Math.min(0.98, (minX + maxX) / 2)),
    cy: Math.max(0.02, Math.min(0.98, (minY + maxY) / 2)),
    r: Math.max(0.07, Math.min(0.32, ((maxX - minX) / 2) * 1.35)), // 唇の少し外側まで
    padded, // 余白リトライで検出したか(計測用)
  };
}

const SHADES = [
  { name: "A4", hex: "#C9A57B" },
  { name: "A3.5", hex: "#D3B189" },
  { name: "A3", hex: "#DCBD97" },
  { name: "A2", hex: "#E5CBA8" },
  { name: "A1", hex: "#EEDBBC" },
  { name: "B2", hex: "#F0E0C4" },
  { name: "B1", hex: "#F5EAD3" },
  { name: "BL", hex: "#FAF3E3" },
];

/* 方式別の到達上限 maxIdx (SHADESのindex):
   - オフィス/ホーム: 6 = B1(歯科医院では過酸化物による漂白が可能)
   - セルフ: 4 = A1(非医療サロンは過酸化物を使えず歯そのものを漂白できない。
     着色除去で「本来の歯の色に戻る」イメージが上限)
   ※セルフの上限(maxIdx)を上げる変更は景表法・優良誤認リスクがあるため禁止 */
const METHODS = [
  { id: "office", label: "オフィス", desc: "歯科医院で施術", perSession: 0.30, maxIdx: 6, unit: "1回 = 歯科医院での施術1回" },
  { id: "home", label: "ホーム", desc: "自宅でマウスピース", perSession: 0.17, maxIdx: 6, unit: "1回 = マウスピースを約2週間連続使用した場合の目安" },
  { id: "self", label: "セルフ", desc: "サロンで自分で照射", perSession: 0.11, maxIdx: 4, unit: "1回 = サロンでの施術1回" },
];

/* 提携プログラム(A8.net)。href=アフィリエイトリンク / pixel=インプレッション計測用1x1画像
   推奨順位の考え方: ①エリア適合 ②方式一致 ③ユーザー希望 ④料金・通いやすさ ⑤EPC等の商業優先度(タイブレーク)
   priority は⑤のタイブレーク用。verifiedAt は情報確認日(30〜45日超えたら再確認すること) */
const AFFILIATES = [
  {
    offerId: "star-whitening",
    name: "スターホワイトニング",
    area: "東京(新宿・銀座・池袋・渋谷ほか)・横浜・大阪など全国",
    areaGroup: "national",
    tag: "オフィス",
    methods: ["office"],
    price: "照射1回 2,950円（税込）",
    priceNote: "来院時の総額は照射回数で変わります。",
    note: "歯科医師・歯科衛生士による施術 / 初回全額返金保証付",
    reason: "費用を抑えて医療ホワイトニングを始めたい方に",
    cta: "照射1回 2,950円〜の料金と予約を見る →",
    stickyCta: "照射1回 2,950円〜の料金と予約を見る",
    priority: 1,
    verifiedAt: "2026年7月",
    href: "https://px.a8.net/svt/ejp?a8mat=4B7WD2+DEUMP6+4466+5ZEMQ",
    pixel: "https://www19.a8.net/0.gif?a8mat=4B7WD2+DEUMP6+4466+5ZEMQ",
    page: "/clinic/star-whitening.html",
  },
  {
    offerId: "white-meister",
    name: "ホワイトマイスター",
    area: "東京・銀座(銀座駅N1出口 徒歩1分)",
    areaGroup: "ginza",
    tag: "オフィス/ホーム",
    methods: ["office", "home"],
    price: "デュアル 初回 ¥31,000（税込）",
    note: "ホワイトニング専門歯科 / 完全個室・マッサージチェア / 通院1回で完結するデュアル",
    reason: "銀座で、通院1回でしっかり白さを目指したい方に",
    cta: "銀座の初回メニューを確認する →",
    stickyCta: "銀座の初回メニューを確認する",
    priority: 2,
    verifiedAt: "2026年9月",
    href: "https://px.a8.net/svt/ejp?a8mat=4B7WD2+DG1HWQ+4TU2+5YRHE",
    pixel: "https://www19.a8.net/0.gif?a8mat=4B7WD2+DG1HWQ+4TU2+5YRHE",
    page: "/clinic/white-meister.html",
  },
  {
    offerId: "whitening-cafe",
    name: "ホワイトニングカフェ",
    area: "全国60店舗以上(北海道〜九州)",
    areaGroup: "national",
    tag: "セルフ",
    methods: ["self"],
    price: "1回 ¥4,980(8分×2回照射)",
    note: "しみない・痛くない・約30分のセルフホワイトニング専門店",
    reason: "まず気軽に、低価格でホワイトニングを試したい方に",
    cta: "1回¥4,980〜の料金と店舗を見る →",
    stickyCta: "1回¥4,980〜の料金と店舗を見る",
    priority: 3,
    verifiedAt: "2026年7月",
    href: "https://px.a8.net/svt/ejp?a8mat=4B7WD2+DE973E+5DVG+5YJRM",
    pixel: "https://www17.a8.net/0.gif?a8mat=4B7WD2+DE973E+5DVG+5YJRM",
    page: "/clinic/whitening-cafe.html",
  },
  {
    offerId: "yc-whitening",
    name: "YCホワイトニング",
    area: "大阪(梅田・心斎橋)",
    areaGroup: "kansai",
    tag: "オフィス",
    methods: ["office"],
    price: "1回 ¥2,970(税込)〜",
    note: "医療機関の薬剤を使用 / 平日20時まで・土日祝も診療",
    reason: "大阪で、通いやすさと価格の両方を重視したい方に",
    cta: "大阪の料金と予約枠を見る →",
    stickyCta: "大阪の料金と予約枠を見る",
    priority: 4,
    verifiedAt: "2026年7月",
    href: "https://t.afi-b.com/visit.php?a=d13632t-T466954h&p=i987887d",
    pixel: "https://t.afi-b.com/lead/d13632t/i987887d/T466954h",
    page: "/clinic/yc-whitening.html",
  },
  {
    // 大阪の医療ホワイトニング専門歯科。方式ごとに別の料金を表示する。
    offerId: "pearl-whitening",
    name: "パールホワイトニング",
    area: "大阪（梅田）",
    areaGroup: "kansai",
    tag: "オフィス/ホーム",
    methods: ["office", "home"],
    price: "料金は公式サイトにて",
    priceByMethod: {
      office: "初回オフィス 19,800円（税込）",
      home: "ホームホワイトニング 39,270円（税込）",
    },
    note: "医療ホワイトニング専門歯科 / 完全個室・しみ止め塗布・施術当日も飲食OK",
    reason: "大阪で、通院と自宅ケアを組み合わせて白さを保ちたい方に",
    cta: "大阪の料金と予約枠を見る →",
    stickyCta: "大阪の料金と予約枠を見る",
    priority: 6,
    verifiedAt: "2026年8月",
    href: "https://t.afi-b.com/visit.php?a=q14008U-e494244m&p=i987887d",
    pixel: "https://t.afi-b.com/lead/q14008U/i987887d/e494244m",
    page: "/clinic/pearl-whitening.html",
  },
  {
    // オンライン診療にもとづき歯科医師が処方した高濃度ジェルを、無人サロンで自分で照射する形態。
    // 過酸化物を使うため到達目安はオフィス相当(methods:["office"])。ただし歯科医院での対面施術
    // ではないので tag で区別すること。⚠️月額制で解約金の条件があるため、必ず注記を残す。
    offerId: "haku-whitening",
    name: "メディカルホワイトニングHAKU",
    area: "全国100店舗(24時間営業の店舗あり)",
    areaGroup: "national",
    tag: "メディカル",
    methods: ["office"],
    price: "月額制。料金・利用条件は店舗ごとに確認",
    note: "オンライン診療+歯科医師の処方による医療ジェルを、無人サロンでセルフ照射",
    reason: "回数を重ねて、自分のペースで通いたい方に",
    cta: "プラン内容と店舗を見る →",
    stickyCta: "プラン内容と店舗を見る",
    priority: 7,
    verifiedAt: "2026年8月",
    href: "https://t.afi-b.com/visit.php?a=z15273H-X498478n&p=i987887d",
    pixel: "https://t.afi-b.com/lead/z15273H/i987887d/X498478n",
    page: "/clinic/haku-whitening.html",
  },
  {
    // 医薬部外品のホワイトニングジェル(自宅ケア)。過酸化物による漂白ではないため
    // methods は self(表面の着色ケア)。歯科のホームホワイトニングとは別物なので混同表記しないこと。
    offerId: "lulu-white",
    name: "ルルシア ルルホワイト",
    area: "自宅ケア(通販・全国)",
    areaGroup: "national",
    tag: "自宅ケア",
    methods: ["self"],
    price: "初回限定キャンペーンあり",
    note: "医薬部外品のホワイトニングジェル / 90日間返金保証(定期コース限定)",
    reason: "通わずに、毎日の歯みがきから始めたい方に",
    cta: "初回限定キャンペーンを見る →",
    stickyCta: "初回限定キャンペーンを見る",
    priority: 5,
    verifiedAt: "2026年7月",
    href: "https://t.afi-b.com/visit.php?a=g12737B-I424874L&p=i987887d",
    pixel: "https://t.afi-b.com/lead/g12737B/i987887d/I424874L",
    page: "/clinic/lulu-white.html",
  },
];

// 方式に対応する料金がない場合は、既存の案内をそのまま表示する。
const offerPriceForMethod = (offer, method) => offer.priceByMethod?.[method] ?? offer.price;

// 結果画像の設定・白さや回数から独立した、掲載サービスの料金例。
const RESULT_METHOD_PRICE_EXAMPLES = [
  { method: "home", label: "ホーム", price: "開始セット 39,270円（税込）", detail: "パール梅田。マウスピース＋ジェル12日分", href: "/whitening/home-price.html", targetPage: "home_price", linkLabel: "ホームの費用・追加費用を見る" },
  { method: "self", label: "セルフ", price: "通常1回 4,980円", detail: "ホワイトニングカフェ。サロンでの着色ケア", href: "/clinic/whitening-cafe.html", targetPage: "clinic_detail", linkLabel: "セルフの料金・コースを見る" },
  { method: "office", label: "オフィス", price: "初回1回 19,800円（税込）", detail: "パール梅田。2回目以降は23,200円（税込）", href: "/whitening/price.html#office-price", targetPage: "price", linkLabel: "オフィスの料金を比べる" },
];

// 既存の紹介ページで使用している各サービスの写真を一覧にも利用する。
const CLINIC_CARD_IMAGES = {
  "star-whitening": "/img/clinic-official/star-hero.jpg",
  "white-meister": "/img/white-meister-clinic.jpg",
  "yc-whitening": "/img/clinic-official/yc-hero.jpg",
  "pearl-whitening": "/img/clinic-official/pearl-hero.webp",
  "haku-whitening": "/img/clinic-official/haku-hero.jpg",
  "whitening-cafe": "/img/clinic-official/cafe-hero.jpg",
  "lulu-white": "/img/clinic-official/lulu-hero.webp",
};

/* トップの掲載一覧を方式でジャンル分けするためのグループ定義。
   AFFILIATESのmethodsと突き合わせ、該当案件が1件もないグループは非表示になる。 */
const CLINIC_GROUPS = [
  {
    key: "office",
    label: "オフィスホワイトニング",
    sub: "歯科医院で施術",
    desc: "医療機関でのみ扱える薬剤を使うため、もともとの歯の色より白くすることを目指せる方式です(効果には個人差があります)。",
  },
  {
    key: "home",
    label: "ホームホワイトニング",
    sub: "歯科医院のマウスピース",
    desc: "歯科医院で作る専用マウスピースを使い、自宅で少しずつ白くしていく方式です。",
  },
  {
    key: "self",
    label: "セルフ・自宅ケア",
    sub: "サロン / 自宅",
    desc: "歯の表面の着色汚れ(ステイン)のケアが中心です。医療行為ではないため、目安は「本来の歯の色」までとなります。",
  },
];

const METHOD_GUIDE = [
  {
    id: "office", icon: "/method1.png", name: "オフィスホワイトニング", place: "歯科医院",
    body: "歯科医院で歯科医師・歯科衛生士が行うホワイトニング。医療機関でのみ扱える高濃度の薬剤を使用するため、比較的少ない回数で変化を実感しやすいとされています。施術前に歯や歯ぐきの状態をチェックしてもらえるのも安心なポイントです。",
    price: "1回 約1〜7万円", fit: "イベント前など、早めに変化を感じたい人",
  },
  {
    id: "home", icon: "/method2.png", name: "ホームホワイトニング", place: "自宅(マウスピース)",
    body: "歯科医院で自分専用のマウスピースを作り、自宅で低濃度の薬剤を使って少しずつ白くしていく方法。時間はかかりますが、自分のペースで続けられ、白さが持続しやすいと言われています。オフィスとの併用(デュアル)も人気です。",
    price: "約1.5〜5万円(マウスピース+薬剤)", fit: "通院の時間が取りにくい人・じっくり続けたい人",
  },
  {
    id: "self", icon: "/method3.png", name: "セルフホワイトニング", place: "サロン",
    body: "サロンなどで、自分で薬剤を塗って光を当てるスタイル。医療行為ではないため薬剤はマイルドで、歯の表面の着色汚れ(ステイン)のケアが中心です。1回あたりの価格が手頃で、気軽に始めやすいのが魅力です。",
    price: "1回 約3千〜1万円", fit: "まずは気軽に試してみたい人",
  },
];

const FAQS = [
  { q: "シミュレーションは無料ですか?", a: "はい、無料・会員登録不要でご利用いただけます。アプリのインストールも不要で、スマホやPCのブラウザだけで動きます。" },
  { q: "アップロードした写真はどこかに送信されますか?", a: "いいえ。写真はお使いの端末(ブラウザ)の中だけで処理され、サーバーには一切送信・保存されません。安心してお試しください。" },
  { q: "シミュレーション通りの白さになりますか?", a: "シミュレーションはあくまで画像加工によるイメージ演出です。実際の施術効果や到達シェードを保証するものではなく、歯の状態や施術内容によって結果は異なります。「なりたい白さのイメージづくり」の目安としてお使いください。" },
  { q: "きれいにシミュレーションするコツはありますか?", a: "明るい場所で撮った、歯がしっかり見える笑顔の写真がおすすめです。正面から撮影し、口元にピントが合っていると、歯色の検出精度が上がります。" },
  { q: "iPhoneで写真が読み込めません", a: "iPhoneの標準設定(HEIC形式)で撮影された写真は読み込めない場合があります。その写真のスクリーンショットを撮って選び直すか、「設定→カメラ→フォーマット→互換性優先」に変更して撮り直すと読み込めます。" },
  { q: "シェードガイドとは何ですか?", a: "歯科医院で使われる歯の色見本のことです。本アプリではA4(やや濃いめ)〜BL(最も明るいブリーチシェード)の8段階で表示しています。日本人の平均はA3前後、自然な白さの上限はB1程度と言われているため、シミュレーションの到達目安はB1までとしています。なお、セルフホワイトニングは歯そのものを漂白するものではなく表面の着色ケアが中心のため、目安の上限は「本来の歯の色(A1相当)」までとしています。" },
  { q: "ホワイトニングは誰でも受けられますか?", a: "虫歯や知覚過敏がある方、妊娠中・授乳中の方などは受けられない場合があります。また、差し歯や詰め物などの人工歯は薬剤では白くなりません。ご自身が受けられるかどうかは、歯科医師にご相談ください。" },
];

const HOWTO_STEPS = [
  { img: "/step1.jpg", title: "笑顔の写真を用意", desc: "歯が見える笑顔の写真をアップロード、またはインカメラでそのまま撮影。" },
  { img: "/step2.jpg", title: "口元を枠で指定", desc: "枠をドラッグして口元に合わせ、スライダーで大きさを調整。" },
  { img: "/step3.jpg", title: "白さをイメージ比較", desc: "方式と回数を選び、Before/Afterをスライダーで見比べ。" },
];

/* --- シェードガイド8色の帯(シグネチャー装飾) --- */
function ShadeStrip({ height = 5, radius = 999, style = {} }) {
  return (
    <div style={{ display: "flex", height, borderRadius: radius, overflow: "hidden", ...style }} aria-hidden="true">
      {SHADES.map((s) => (
        <div key={s.name} style={{ flex: 1, background: s.hex }} />
      ))}
    </div>
  );
}

/* --- 歯っぽいピクセルの判定(簡易ヒューリスティック) --- */
function toothMask(r, g, b) {
  const brightness = (r + g + b) / 3;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const sat = max - min;
  if (brightness < 95) return 0;
  if (sat > 85) return 0;
  if (b > r + 12) return 0; // 青すぎるものは除外
  if (g > r + 10) return 0; // 緑すぎるものは除外
  // 明るく低彩度なほど強くマスク
  const bw = Math.min(1, (brightness - 95) / 90);
  const sw = 1 - Math.min(1, sat / 85);
  return Math.min(1, bw * 0.6 + sw * 0.6);
}

function applyWhitening(src, dst, intensity, w, h, region) {
  const s = src.data;
  const d = dst.data;
  const cx = region.cx * w;
  const cy = region.cy * h;
  const rx = Math.max(8, region.r * w);
  const ry = Math.max(6, rx * 0.55);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const r = s[i], g = s[i + 1], b = s[i + 2];
      // 楕円の内側だけ処理(縁はなめらかにフェード)
      const dx = (x - cx) / rx;
      const dy = (y - cy) / ry;
      const dist = dx * dx + dy * dy;
      let area = 0;
      if (dist < 0.75) area = 1;
      else if (dist < 1.2) area = (1.2 - dist) / 0.45;
      const m = area > 0 ? toothMask(r, g, b) * intensity * area : 0;
      if (m > 0.01) {
        // 白方向へブレンド + 黄ばみ(青チャンネル不足)を補正
        d[i] = r + (255 - r) * m * 0.75;
        d[i + 1] = g + (255 - g) * m * 0.78;
        d[i + 2] = Math.min(255, b + (255 - b) * m * 0.95);
        d[i + 3] = s[i + 3];
      } else {
        d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = s[i + 3];
      }
    }
  }
}

// 画面内の割合で実表示を判定。タブ復帰時は古い交差率を使わず、観測し直す。
function useResultImpression(ref, key, onViewed) {
  const callback = useRef(onViewed);
  React.useLayoutEffect(() => { callback.current = onViewed; });
  React.useLayoutEffect(() => {
    const node = ref.current;
    if (!node || !key || typeof IntersectionObserver === "undefined") return;
    let observer;
    const watch = () => {
      observer?.disconnect();
      observer = null;
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      observer = new IntersectionObserver((entries, current) => {
        if (current !== observer || document.visibilityState !== "visible" || !document.hasFocus()) return;
        const entry = entries[entries.length - 1];
        if (entry?.isIntersecting && entry.intersectionRatio >= 0.35) {
          current.disconnect();
          callback.current();
        }
      }, { threshold: 0.35 });
      observer.observe(node);
    };
    watch();
    document.addEventListener("visibilitychange", watch);
    window.addEventListener("focus", watch);
    window.addEventListener("blur", watch);
    return () => {
      observer?.disconnect();
      observer = null;
      document.removeEventListener("visibilitychange", watch);
      window.removeEventListener("focus", watch);
      window.removeEventListener("blur", watch);
    };
  }, [ref, key]);
}

// 写真は各サービスの既存紹介素材。店舗の外観・施術結果を示すものではない。
const UMEDA_SERVICES = [
  { name: "YC", image: "yc-umeda-interior.png", topic: "施術料金" },
  { name: "パール", image: "pearl-interior.jpg", topic: "施術料金" },
  { name: "HAKU", image: "haku-hero.jpg", topic: "無料体験" },
];

// 画像プレビューの方式とは別に、梅田でどう始めたいかを選ぶ。
const UMEDA_CHOICES = [
  { key: "single", label: "費用を抑えて1回試したい", id: "yc-whitening",
    lead: "まずは気軽に試したい", title: "YCホワイトニング 梅田院",
    image: "yc-umeda-interior.png", price: "BASIC 1回 2,970円（税込）",
    reason: "コースを組まず、8分の照射を1回ずつ選べます。" },
  { key: "consult", label: "じっくり相談してから受けたい", id: "pearl-whitening",
    lead: "じっくり相談して決めたい", title: "パールホワイトニング 梅田院",
    image: "pearl-interior.jpg", price: "初回オフィス 19,800円（税込）",
    reason: "初回は施術の前に、30分のカウンセリングがあります。" },
  { key: "private", label: "個室で自分で照射したい", id: "haku-whitening",
    lead: "人目を気にせず通いたい", title: "HAKU 大阪梅田店",
    image: "haku-hero.jpg", price: "初回のオンライン相談は無料",
    reason: "店舗の個室でセルフ照射。初回は利用説明で、医療ジェルには診療・処方が必要です。月額・解約条件は店舗でご確認ください。" },
  { key: "at_home", label: "自宅でマウスピースを使いたい", id: "pearl-whitening",
    lead: "自宅で自分のペースで続けたい", title: "パールホワイトニング 梅田院",
    image: "pearl-interior.jpg", price: "ホーム 39,270円（税込）",
    reason: "上下のマウスピースと、12日分のジェルがセットです。" },
];

function UmedaSummary({ method, compact = false }) {
  return (
    <div style={{ marginBottom: compact ? 14 : 22 }}>
      {method !== "office" && (
        <p style={{ margin: "0 0 16px", color: "var(--text-muted)" }}>選んだ方式以外も含む3社です。</p>
      )}
      <ul className={compact ? "hm-umeda hm-umeda-compact" : "hm-umeda"}>
        {UMEDA_SERVICES.map(({ name, image, topic }) => (
          <li key={name}>
            <img src={"/img/clinic-official/" + image} alt="" />
            <strong>{name}</strong>
            <span>{topic}</span>
          </li>
        ))}
      </ul>
      <div style={{ display: "flex", justifyContent: "center", alignItems: "center", gap: 6, marginTop: compact ? 12 : 22, color: "var(--text-muted)" }}>
        <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0Z" /><circle cx="12" cy="10" r="2.5" />
        </svg>
        駅からのアクセスも比較
      </div>
    </div>
  );
}

export default function WhiteningSimulator() {
  const [screen, setScreen] = useState("home"); // home | sim
  const [imgSrc, setImgSrc] = useState(null);
  const [method, setMethod] = useState("office");
  const [sessions, setSessions] = useState(3);
  const [split, setSplit] = useState(0.5);
  const [cameraOn, setCameraOn] = useState(false);
  const [camError, setCamError] = useState("");
  const [imgStatus, setImgStatus] = useState("");
  const [mouth, setMouth] = useState({ cx: 0.5, cy: 0.62, r: 0.16 }); // 口元エリア(相対座標)
  const [editMode, setEditMode] = useState("area"); // area(エリア調整) | compare(比較)
  const [startShade, setStartShade] = useState(2); // 開始シェード(今の歯の色): 1=A3.5 / 2=A3(既定) / 3=A2
  const [simIntent, setSimIntent] = useState(null); // シミュ→店舗リストへの引き継ぎ { method, methodLabel, shade }
  const [detecting, setDetecting] = useState(false); // 口元自動検出中
  const [detectMsg, setDetectMsg] = useState(""); // 自動検出の結果メッセージ
  const [offerCardVisible, setOfferCardVisible] = useState(true); // 結果オファーカードが表示域にあるか(固定CTA制御)
  const [timing, setTiming] = useState(null); // Phase2-1: いつまでに白くしたいか(2w | 1-3m | undecided)
  const [areaPreference, setAreaPreference] = useState(null); // ginza | osaka_umeda | other_or_undecided
  const [umedaChoice, setUmedaChoice] = useState(null);
  const resultHeadingRef = useRef(null);
  const [clinicPromptVisible, setClinicPromptVisible] = useState(false);
  const [clinicPromptInline, setClinicPromptInline] = useState(false);
  const [, setPromptEngagement] = useState({ activeSeconds: 0, interactionCount: 0, eligible: false });

  const canvasRef = useRef(null);
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const imgRef = useRef(null);
  const dragRef = useRef(false);
  const userMovedRef = useRef(false); // 検出完了前にユーザーが枠を動かしたか
  const detectSeqRef = useRef(0); // 画像切替時に古い検出結果を破棄するための連番
  const resultViewedRef = useRef(false); // sim_result_view を1セッション1回に
  const impressedOffers = useRef(new Set());
  const areaGuideRef = useRef(null);
  const areaQuestionRef = useRef(null);
  const umedaButtonRef = useRef(null);
  const [photoRevision, setPhotoRevision] = useState(0);
  const questionViews = useRef(new Set());
  const viewedAreaGuides = useRef(new Set());
  const primaryCardRef = useRef(null);
  const promptElementRef = useRef(null);
  const promptViewedRef = useRef(false);
  const offerCardRef = useRef(null); // 2問と候補全体の可視監視用
  const selfCareOfferRef = useRef(null);
  const selfCareOfferImpressedRef = useRef(false);
  const autoEntryStartedRef = useRef(false); // URLパラメータ付き導線での二重起動を防止
  const simEntryTrackedRef = useRef(false); // sim_entry / 旧互換イベントを1ページ表示につき1回に
  const splitRef = useRef(split);
  const splitDragStartRef = useRef(split);
  const lastCompareDragRef = useRef(0);
  const clinicPromptRef = useRef({ activeMs: 0, interactionCount: 0, eligible: Boolean(getPromptSessionValue("eligible")), lastActiveAt: null });
  const clinicPromptEligibleTrackedRef = useRef(Boolean(getPromptSessionValue("eligible")));
  const clinicPromptShownRef = useRef(Boolean(getPromptSessionValue("shown")));
  const clinicPromptSuppressedRef = useRef(
    CLINIC_PROMPT_CONFIG.enabled && Boolean(getPromptSessionValue("shown") || getPromptSessionValue("acted"))
  );
  const clinicPromptLastActivityRef = useRef(promptNow());
  const clinicPromptOfferImpressionRef = useRef(false);
  // ファネルを流入元ごとに分解するため、シミュレーターを開いた時点の文脈を保持する。
  // URLのUTMは計測後に消すため、以降のイベントにも同じ文脈を引き継ぐ。
  const entryContextRef = useRef({
    source_page: "simulator",
    entry_point: "direct",
    placement: "direct",
  });

  const m = METHODS.find((x) => x.id === method);
  // 方式別の到達上限(maxIdx)で、シェードゲージと画像加工のintensityを同期してキャップする。
  // ゲージだけ制限して画像は白いまま、という乖離(優良誤認リスク)を防ぐ。
  const maxIdx = m.maxIdx ?? 6;
  const rawIntensity = Math.min(0.85, 1 - Math.pow(1 - m.perSession, sessions));
  const intensity = Math.min(rawIntensity, (maxIdx - startShade) / 7); // 画像とゲージを同期
  const shadeIdx = Math.min(maxIdx, startShade + Math.round(intensity * 7));
  const atSelfCeiling = m.id === "self" && rawIntensity > intensity + 0.001; // セルフ上限到達フラグ

  /* ---------- 結果画面オファー(推奨1件の選定と計測) ----------
     通常は方式一致→priorityの順を維持。銀座へ行ける急ぎのオフィス希望だけ、
     ホワイトマイスターを主推奨に切り替える。 */
  const OFFER_VARIANT = "v13_wm_ginza";
  const defaultRankedOffers = [...AFFILIATES].sort((a, b) => {
    const am = a.methods.includes(method) ? 0 : 1;
    const bm = b.methods.includes(method) ? 0 : 1;
    if (am !== bm) return am - bm;
    return (a.priority ?? 99) - (b.priority ?? 99);
  });
  const resultOpen = screen === "sim" && editMode === "compare" && Boolean(imgSrc);
  const isGinzaUrgent = method === "office" && timing === "2w" && areaPreference === "ginza";
  const isOsaka = areaPreference === "osaka_umeda";
  const pick = isOsaka && UMEDA_CHOICES.find(item => item.key === umedaChoice);
  const pickedOffer = pick && AFFILIATES.find(item => item.offerId === pick.id);
  const answersComplete = isOsaka ? Boolean(pick) : Boolean(timing && areaPreference);
  // ホーム単独の地域適合を確認できない場合は、銀座のデュアルや大阪限定院に直送しない。
  const isHomeGuide = !isOsaka && method === "home";
  const homeGuideUrl = "/whitening/home-price.html";
  const homeGuideLabel = "ホームの費用・追加費用を見る";
  const comparisonOnly = isOsaka || isHomeGuide;
  const showGinzaGuide = resultOpen && areaPreference === "ginza" && method === "office"
    && [null, "undecided", "1-3m"].includes(timing);
  const osakaTitle = "大阪・梅田｜初回の違いは？";
  const osakaCta = "梅田3社の初回費用・内容を比較 →";
  const areaGuideParams = (placement) => ({
    source_page: "simulator", placement, method, timing: timing ?? "unknown",
    area_group: areaPreference,
    ...(areaPreference === "ginza" ? { offer_id: "white-meister" } : {}),
  });
  const osakaComparisonUrl = "/whitening/price.html?hm_from=result_area_comparison#osaka-umeda";
  const trackOsakaComparison = (placement) => {
    suppressClinicPrompt("continue_simulation");
    clearPromptOrigin();
    track("to_price_page", { ...areaGuideParams(placement), target_page: "price" });
  };
  const recommendationRule = isGinzaUrgent ? "ginza_urgent" : "default";
  const whiteMeisterOffer = AFFILIATES.find((offer) => offer.offerId === "white-meister");
  const rankedOffers = isGinzaUrgent && whiteMeisterOffer
    ? [whiteMeisterOffer, ...defaultRankedOffers.filter((offer) => offer.offerId !== "white-meister")]
    : defaultRankedOffers;
  const recommendedOffer = rankedOffers[0];
  // 条件に合わない人へホワイトマイスターを強く送客しないため、通常時は代替候補からも外す。
  const alternativeOffers = rankedOffers
    .filter((offer) => offer.offerId !== recommendedOffer.offerId && (isGinzaUrgent || offer.offerId !== "white-meister"))
    .slice(0, 2);
  const recMatched = recommendedOffer.methods.includes(method); // 選択方式と一致するか
  const primaryHeading = isGinzaUrgent ? "銀座で、短期間に始めたい方へ" : (recMatched ? "この白さを目指すなら" : "もっと白さを目指したいなら");
  const primaryRecommendationText = isGinzaUrgent
    ? "通院1回＋自宅ケア。予約条件は公式サイトでご確認ください。"
    : recommendedOffer.reason;
  const primaryCta = isGinzaUrgent || recommendedOffer.offerId === "star-whitening"
    ? "公式で料金・Web予約を確認" : recommendedOffer.cta;
  const primaryStickyCta = isGinzaUrgent ? "公式で料金・Web予約を確認する" : `${recommendedOffer.stickyCta} →`;
  const selectedAreaGroup = areaPreference || "other_or_undecided";
  const offerParams = (offer, offerPlacement, alternativeRank = null) => ({
    offer_id: offer.offerId,
    placement: offerPlacement,
    position: offerPlacement, // 既存のposition分析を維持
    offer_placement: offerPlacement,
    ...(alternativeRank ? { alternative_rank: alternativeRank } : {}),
    method,
    timing,
    treatment_count: sessions, // GA4のsessionsと衝突しない名称
    shade_before: SHADES[startShade].name,
    shade_after: SHADES[shadeIdx].name,
    recommendation_reason: offer.reason,
    recommendation_rule: recommendationRule,
    area_group: selectedAreaGroup,
    offer_area_group: offer.areaGroup,
    variant: OFFER_VARIANT,
    source_page: "simulator",
    entry_point: entryContextRef.current.entry_point,
    funnel_version: FUNNEL_VERSION,
  });
  const umedaParams = choice => ({
    source_page: "simulator", area_group: "osaka_umeda",
    umeda_choice: choice.key, offer_id: choice.id,
  });
  const trackOfferClick = (offer, offerPlacement, alternativeRank = null, choice = null) => {
    // 既存の送客CTAを選んだタブでは、新しい案内を重ねない。
    suppressClinicPrompt("continue_simulation");
    const params = offerParams(offer, offerPlacement, alternativeRank);
    if (choice) Object.assign(params, umedaParams(choice));
    // 既存のABテスト用イベントを残しつつ、ページ横断の送客KPIも揃える。
    track("offer_click", params);
    track("affiliate_click", { ...entryContextRef.current, ...params, source_page: "simulator" });
  };
  const trackSelfCareOfferClick = () => {
    // 医院の案内ポップアップや推薦ロジックには触れない。
    const params = offerParams(WHITE_MEDICAL_CLEAR, "result_self_care");
    track("offer_click", params);
    track("affiliate_click", { ...entryContextRef.current, ...params, source_page: "simulator" });
  };
  const trackClinicListClick = (offer, groupMethod) => {
    suppressClinicPrompt("continue_simulation");
    const params = offerParams(offer, "clinic_list");
    track("affiliate_click", {
      ...entryContextRef.current,
      clinic: offer.name,
      ...params,
      method: groupMethod,
      source_page: "simulator",
    });
  };

  // 最後の未回答項目を選んだときだけ、同じ画面で候補へ案内する。
  // 回答の修正や写真の再調整ではスクロール位置を変えない。
  const revealRecommendations = () => {
    requestAnimationFrame(() => {
      const heading = resultHeadingRef.current;
      if (!heading) return;
      heading.focus({ preventScroll: true });
      heading.scrollIntoView({
        block: "start",
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
      });
    });
  };
  const selectTiming = (t) => {
    const didChange = timing !== t;
    setTiming(t);
    if (!timing && areaPreference) revealRecommendations();
    const nextMethod = t === "2w" && method !== "office" ? "office" : method;
    if (nextMethod !== method) setMethod(nextMethod);
    if (didChange) notePromptInteraction();
    track("whiteness_timing_selected", { timing: t, method: nextMethod, variant: OFFER_VARIANT, source_page: "simulator" });
  };
  const selectAreaPreference = (nextArea) => {
    const didChange = areaPreference !== nextArea;
    setAreaPreference(nextArea);
    if (didChange && (isOsaka || nextArea === "osaka_umeda")) {
      setTiming(null);
      setUmedaChoice(null);
    } else if (!areaPreference && timing) revealRecommendations();
    if (didChange) notePromptInteraction();
    track("whiteness_area_selected", {
      area_group: nextArea,
      timing: nextArea === "osaka_umeda" ? null : timing,
      method,
      variant: OFFER_VARIANT,
      source_page: "simulator",
    });
  };

  /* ---------- 結果画面の利用に応じた医院・料金案内 ----------
     写真・シェード等は保存も送信もしない。ここで保持するのは、同一タブで
     すでに案内を表示/操作したか、という最小限の状態だけ。 */
  const promptAreaGroup = areaPreference === "osaka_umeda" ? "osaka_umeda" : areaPreference === "ginza"
    ? "ginza"
    : areaPreference === "other_or_undecided" ? "other_or_undecided" : "unknown";
  const promptIsConcrete = Boolean(isGinzaUrgent && whiteMeisterOffer);
  const promptOffer = promptIsConcrete ? whiteMeisterOffer : null;
  const promptType = promptOffer ? "clinic_detail" : isHomeGuide ? "home_price" : "price_area_compare";
  const promptDestination = promptOffer
    ? `${promptOffer.page}?hm_from=result_engagement_prompt&hm_prompt=${CLINIC_PROMPT_CONFIG.version}`
    : isHomeGuide ? `${homeGuideUrl}?hm_from=result_engagement_prompt&hm_prompt=${CLINIC_PROMPT_CONFIG.version}`
    : `/whitening/price.html?hm_from=result_engagement_prompt&hm_prompt=${CLINIC_PROMPT_CONFIG.version}#${isOsaka ? "osaka-umeda" : "locations"}`;
  const promptPayload = (extra = {}) => ({
    source_page: "simulator",
    placement: CLINIC_PROMPT_CONFIG.originPlacement,
    entry_point: entryContextRef.current.entry_point,
    funnel_version: FUNNEL_VERSION,
    prompt_version: CLINIC_PROMPT_CONFIG.version,
    ...(clinicPromptVisible ? { prompt_display: clinicPromptInline ? "inline" : "fixed" } : {}),
    trigger_rule: CLINIC_PROMPT_CONFIG.triggerRule,
    interaction_count: clinicPromptRef.current.interactionCount,
    active_result_seconds: Math.floor(clinicPromptRef.current.activeMs / 1000),
    method: method || "unknown",
    timing: timing || "unknown",
    area_group: promptAreaGroup,
    ...(promptOffer ? { offer_id: promptOffer.offerId } : {}),
    ...extra,
  });
  const suppressClinicPrompt = (reason, { trackDismiss = false } = {}) => {
    if (!CLINIC_PROMPT_CONFIG.enabled) return;
    const wasVisible = clinicPromptVisible;
    clinicPromptSuppressedRef.current = true;
    setPromptSessionValue("acted");
    setClinicPromptVisible(false);
    if (trackDismiss && wasVisible && promptViewedRef.current) {
      track("clinic_prompt_dismiss", promptPayload({ close_reason: reason }));
      if (typeof window !== "undefined" && typeof window.clarity === "function") window.clarity("event", "clinic_prompt_dismiss");
    }
  };
  const notePromptInteraction = () => {
    if (!CLINIC_PROMPT_CONFIG.enabled || screen !== "sim" || editMode !== "compare" || !imgSrc || cameraOn || detecting || imgStatus) return;
    const state = clinicPromptRef.current;
    state.interactionCount += 1;
    clinicPromptLastActivityRef.current = promptNow();
    setPromptEngagement({ activeSeconds: Math.floor(state.activeMs / 1000), interactionCount: state.interactionCount, eligible: state.eligible });
  };
  const holdClinicPrompt = () => {
    if (CLINIC_PROMPT_CONFIG.enabled) clinicPromptLastActivityRef.current = promptNow();
  };
  const resetPromptForImage = () => {
    setPhotoRevision(n => n + 1);
    impressedOffers.current.clear();
    viewedAreaGuides.current.clear();
    if (!CLINIC_PROMPT_CONFIG.enabled) return;
    clinicPromptRef.current = { activeMs: 0, interactionCount: 0, eligible: false, lastActiveAt: null };
    clinicPromptLastActivityRef.current = promptNow();
    splitRef.current = 0.5;
    splitDragStartRef.current = 0.5;
    setSplit(0.5);
    setClinicPromptVisible(false);
    setPromptEngagement({ activeSeconds: 0, interactionCount: 0, eligible: false });
  };
  const closeClinicPrompt = () => suppressClinicPrompt("close_button", { trackDismiss: true });
  const continueSimulationFromPrompt = () => suppressClinicPrompt("continue_simulation", { trackDismiss: true });
  const selectPromptDestination = () => {
    track("clinic_prompt_click", promptPayload({
      destination_type: promptType,
      click_target: "primary",
    }));
    if (typeof window !== "undefined" && typeof window.clarity === "function") window.clarity("event", "clinic_prompt_click");
    clinicPromptSuppressedRef.current = true;
    setPromptSessionValue("acted");
    setClinicPromptVisible(false);
    if (isHomeGuide) trackHomeGuide(CLINIC_PROMPT_CONFIG.originPlacement);
  };
  const clearPromptOrigin = () => {
    try { window.sessionStorage.removeItem(promptStorageKey("origin")); } catch { /* storage disabled */ }
  };
  const trackHomeGuide = (placement) => {
    if (placement !== CLINIC_PROMPT_CONFIG.originPlacement) {
      suppressClinicPrompt("continue_simulation");
      clearPromptOrigin();
    }
    track("to_home_price", { source_page: "simulator", method: "home", placement, target_page: "home_price" });
  };
  const renderDetailLink = (offer, placement, ginzaMenu = false) => {
    if (!offer?.page) return null;
    const label = "料金の内訳・アクセスを見る →";
    return (
      <a href={ginzaMenu ? offer.page + "#menus" : offer.page}
        ref={ginzaMenu ? areaGuideRef : null}
        onClick={() => {
          suppressClinicPrompt("continue_simulation");
          clearPromptOrigin();
          track("clinic_detail_view", ginzaMenu ? areaGuideParams(placement)
            : { source_page: "simulator", offer_id: offer.offerId, placement, method });
          if (typeof window.clarity === "function") window.clarity("event", "clinic_detail_view");
        }}
        aria-label={ginzaMenu ? undefined : offer.name + "｜料金の内訳・アクセスを見る"}
        className={ginzaMenu ? "hm-result-detail hm-result-ginza" : "hm-result-detail"}
        style={ginzaMenu ? (showGinzaGuide ? { marginBottom: 28 } : { marginTop: 20 }) : undefined}
      >
        {ginzaMenu ? <>
          <img src="/img/wm-interior-02.jpg" alt="" width="96" height="80" />
          <span style={{ color: C.ink }}>銀座｜ホワイトマイスター
            <span style={{ color: "var(--link)" }}>初回メニューと料金 →</span>
          </span>
        </> : label}
      </a>
    );
  };
  const timingNote =
    timing === "2w" ? "お急ぎなら、少ない回数で変化を感じやすい歯科医院のオフィスホワイトニングがおすすめです。"
    : timing === "1-3m" ? "じっくり派なら、自宅で続けるホームホワイトニングも選択肢です(対応医院は順次追加予定)。まずは下記で始めやすい医院をチェック。"
    : timing === "undecided" ? "まずは気軽に、料金や予約枠だけでも見てみるのがおすすめです。"
    : null;

  /* ---------- Phase2-2: 結果画像の保存・シェア ----------
     Before/Afterを1枚に合成し、下部バンドに「イメージであり効果を保証しない」注記 +
     ロゴ(文字) + シェード目安 + URL を焼き込む(画像単体で拡散しても誤認しないための法務要件)。 */
  const composeShareCanvas = () => {
    const img = imgRef.current;
    if (!img) return null;
    const maxW = 720;
    const scale = Math.min(1, maxW / img.width);
    const w = Math.round(img.width * scale);
    const h = Math.round(img.height * scale);
    const band = Math.round(Math.max(104, w * 0.2)); // 下部注記バンド
    const out = document.createElement("canvas");
    out.width = w; out.height = h + band;
    const ctx = out.getContext("2d");

    // 左Before / 右After の合成
    ctx.drawImage(img, 0, 0, w, h);
    const base = document.createElement("canvas"); base.width = w; base.height = h;
    const bctx = base.getContext("2d");
    bctx.drawImage(img, 0, 0, w, h);
    const before = bctx.getImageData(0, 0, w, h);
    const after = bctx.createImageData(w, h);
    applyWhitening(before, after, intensity, w, h, mouth);
    const ac = document.createElement("canvas"); ac.width = w; ac.height = h;
    ac.getContext("2d").putImageData(after, 0, 0);
    const half = Math.round(w * mouth.cx);
    ctx.drawImage(ac, half, 0, w - half, h, half, 0, w - half, h);
    ctx.fillStyle = "rgba(255,255,255,0.9)"; ctx.fillRect(half - 1, 0, 2, h);

    // BEFORE / AFTER ラベル
    const pad = Math.round(w * 0.025);
    const drawTag = (text, x, bg, fg) => {
      ctx.font = `900 ${Math.round(w * 0.028)}px sans-serif`;
      const tw = ctx.measureText(text).width;
      const bw = tw + Math.round(w * 0.03);
      const bh = Math.round(w * 0.05);
      ctx.fillStyle = bg; ctx.fillRect(x, pad, bw, bh);
      ctx.fillStyle = fg; ctx.textBaseline = "middle"; ctx.textAlign = "left";
      ctx.fillText(text, x + Math.round(w * 0.015), pad + bh / 2);
      ctx.textBaseline = "top";
      return bw;
    };
    drawTag("BEFORE", pad, "rgba(43,36,26,0.6)", "#fff");
    const aw = ctx.measureText("AFTER").width + Math.round(w * 0.03);
    drawTag("AFTER", w - pad - aw, C.gold, "#fff");

    // 下部バンド
    ctx.fillStyle = C.champagne; ctx.fillRect(0, h, w, band);
    ctx.fillStyle = C.gold; ctx.fillRect(0, h, w, Math.max(3, Math.round(band * 0.04)));
    ctx.textAlign = "left"; ctx.textBaseline = "top";
    ctx.fillStyle = C.ink;
    ctx.font = `700 ${Math.round(w * 0.046)}px 'Hiragino Mincho ProN','Shippori Mincho',serif`;
    ctx.fillText("ハミュレーション", pad, h + Math.round(band * 0.13));
    ctx.fillStyle = C.goldDark;
    ctx.font = `700 ${Math.round(w * 0.03)}px sans-serif`;
    ctx.textAlign = "right";
    ctx.fillText("hamulation.com", w - pad, h + Math.round(band * 0.16));
    ctx.textAlign = "left";
    ctx.font = `700 ${Math.round(w * 0.032)}px sans-serif`;
    ctx.fillText(`${m.label}ホワイトニング ${sessions}回で「${SHADES[shadeIdx].name}」相当の白さイメージ`, pad, h + Math.round(band * 0.45));
    ctx.fillStyle = C.sub;
    ctx.font = `400 ${Math.round(w * 0.026)}px sans-serif`;
    ctx.fillText("※シミュレーションによるイメージで、効果を保証するものではありません", pad, h + Math.round(band * 0.68));
    return out;
  };

  const downloadCanvas = (blob) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = "hamulation-simulation.png";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const shareTrack = (evName) => track(evName, {
    method, treatment_count: sessions, shade_after: SHADES[shadeIdx].name,
    variant: OFFER_VARIANT, source_page: "simulator",
  });
  const saveResultImage = () => {
    holdClinicPrompt();
    const canvas = composeShareCanvas();
    if (!canvas) return;
    canvas.toBlob((blob) => { if (!blob) return; downloadCanvas(blob); shareTrack("result_save"); }, "image/png");
  };
  const shareResultImage = () => {
    holdClinicPrompt();
    const canvas = composeShareCanvas();
    if (!canvas) return;
    canvas.toBlob(async (blob) => {
      if (!blob) return;
      const file = new File([blob], "hamulation-simulation.png", { type: "image/png" });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({ files: [file], title: "ハミュレーション", text: "ホワイトニング後の白さをシミュレーションしてみました。hamulation.com" });
          shareTrack("result_share");
        } catch (_) { /* ユーザーがキャンセル */ }
      } else {
        downloadCanvas(blob); shareTrack("result_save"); // 非対応環境は保存にフォールバック
      }
    }, "image/png");
  };

  // 比較画面に最初に到達したとき、ユニークな結果表示を1回だけ計測(KPIの分母)
  useEffect(() => {
    if (screen === "sim" && editMode === "compare" && imgSrc && !resultViewedRef.current) {
      resultViewedRef.current = true;
      track("sim_result_view", {
        ...entryContextRef.current,
        method, treatment_count: sessions,
        shade_before: SHADES[startShade].name, shade_after: SHADES[shadeIdx].name,
        variant: OFFER_VARIANT, source_page: "simulator",
        funnel_version: FUNNEL_VERSION,
      });
    }
  }, [screen, editMode, imgSrc]); // eslint-disable-line react-hooks/exhaustive-deps

  // 結果画面を実際に見ている時間だけを合算し、しきい値を満たした後も
  // 既存オファーカードが見えている間は案内を出さない。スクロール直後・ドラッグ中も保留する。
  useEffect(() => {
    if (!CLINIC_PROMPT_CONFIG.enabled) return undefined;
    const validResult = screen === "sim" && editMode === "compare" && Boolean(imgSrc && imgRef.current)
      && !cameraOn && !detecting && !imgStatus;
    if (!validResult) {
      clinicPromptRef.current.lastActiveAt = null;
      return undefined;
    }

    const updateActivity = () => { clinicPromptLastActivityRef.current = promptNow(); };
    // 背景タブではタイマーが停止することがある。復帰時に非表示時間を加算しない。
    const resetActiveClock = () => {
      clinicPromptRef.current.lastActiveAt = null;
      updateActivity();
    };
    const tick = () => {
      const now = promptNow();
      const state = clinicPromptRef.current;
      const active = typeof document !== "undefined"
        && document.visibilityState === "visible"
        && (typeof document.hasFocus !== "function" || document.hasFocus());
      if (active) {
        if (state.lastActiveAt == null) state.lastActiveAt = now;
        else {
          state.activeMs += Math.max(0, now - state.lastActiveAt);
          state.lastActiveAt = now;
        }
      } else {
        state.lastActiveAt = null;
        return;
      }

      const idleEnough = now - clinicPromptLastActivityRef.current >= CLINIC_PROMPT_CONFIG.idleDelayMs;
      const meetsThreshold = state.activeMs >= CLINIC_PROMPT_CONFIG.activeResultSeconds * 1000
        && state.interactionCount >= CLINIC_PROMPT_CONFIG.meaningfulInteractions && idleEnough;
      if (meetsThreshold && !state.eligible) {
        state.eligible = true;
        setPromptEngagement({ activeSeconds: Math.floor(state.activeMs / 1000), interactionCount: state.interactionCount, eligible: true });
        if (!clinicPromptEligibleTrackedRef.current) {
          clinicPromptEligibleTrackedRef.current = true;
          setPromptSessionValue("eligible");
          track("clinic_prompt_eligible", promptPayload());
        }
      }

      const mayShow = state.eligible
        && !clinicPromptShownRef.current
        && !clinicPromptSuppressedRef.current
        && !clinicPromptVisible
        && !offerCardVisible
        && !dragRef.current
        && idleEnough;
      if (mayShow) {
        const useInline = typeof window !== "undefined" && (window.innerWidth < 390 || window.innerHeight < 650);
        clinicPromptShownRef.current = true;
        setPromptSessionValue("shown");
        // 同一タブでは再掲しない。表示計測と追従ボタンの表示可否は別に判定。
        clinicPromptSuppressedRef.current = true;
        setClinicPromptInline(useInline);
        setClinicPromptVisible(true);
      }
    };
    const timer = window.setInterval(tick, 250);
    window.addEventListener("scroll", updateActivity, { passive: true });
    document.addEventListener("visibilitychange", resetActiveClock);
    window.addEventListener("blur", resetActiveClock);
    window.addEventListener("focus", resetActiveClock);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("scroll", updateActivity);
      document.removeEventListener("visibilitychange", resetActiveClock);
      window.removeEventListener("blur", resetActiveClock);
      window.removeEventListener("focus", resetActiveClock);
    };
  }, [screen, editMode, imgSrc, cameraOn, detecting, imgStatus, offerCardVisible, clinicPromptVisible, method, timing, areaPreference, promptOffer]); // eslint-disable-line react-hooks/exhaustive-deps

  // 入口イベントはすべてここを通す。旧イベントは残しつつ、以後の分析では
  // sim_entry を開始の基準にする。
  const openSimulator = (context) => {
    entryContextRef.current = {
      source_page: "simulator",
      entry_point: context.entry_point,
      placement: context.placement,
    };
    setScreen("sim");
    window.scrollTo(0, 0);

    if (!simEntryTrackedRef.current) {
      simEntryTrackedRef.current = true;
      const payload = { ...entryContextRef.current, funnel_version: FUNNEL_VERSION };
      track("sim_entry", payload);
      track("sim_start", payload); // 既存レポートとの互換性を維持
      track("sim_open", payload); // 既存レポートとの互換性を維持
    }
    getVision().catch(() => {}); // 写真選択中にモデルを先読み(ウォームアップ)
  };

  // 料金ページなどからの着地後に、もう一度CTAを押させず画像選択画面へ案内する。
  // 内部導線の hm_entry は分析後にURLから除去し、外部UTMはGA4標準の集客属性に任せる。
  useEffect(() => {
    if (autoEntryStartedRef.current || typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const hmEntry = params.get("hm_entry");
    const utmSource = params.get("utm_source");
    if (!hmEntry && !utmSource) return;

    autoEntryStartedRef.current = true;
    if (hmEntry) {
      openSimulator({ entry_point: "internal_cta", placement: hmEntry });
    } else {
      openSimulator({
        entry_point: "campaign",
        placement: params.get("utm_content") || params.get("utm_campaign") || "unknown",
      });
    }

    ["hm_entry", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"].forEach((key) => params.delete(key));
    const search = params.toString();
    window.history.replaceState({}, "", `${window.location.pathname}${search ? `?${search}` : ""}${window.location.hash}`);
  }, []);

  /* スクロール演出: .hm-reveal が画面内に入ったら is-visible を付与(1要素1回)。
     OS側で「視差効果を減らす」が有効な場合はアニメーションせず即表示する。 */
  useEffect(() => {
    if (screen !== "home") return;
    const reduce = typeof window !== "undefined" && window.matchMedia
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // IO非対応 or アニメ抑制設定なら、演出せず通常表示のまま(body.hm-anim を付けない)
    if (reduce || typeof IntersectionObserver === "undefined") return;

    document.body.classList.add("hm-anim");
    const showIfInView = () => {
      document.querySelectorAll(".hm-reveal:not(.is-visible)").forEach((el) => {
        const r = el.getBoundingClientRect();
        if (r.top < window.innerHeight && r.bottom > 0) el.classList.add("is-visible");
      });
    };
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((e) => {
          if (e.isIntersecting) {
            e.target.classList.add("is-visible");
            io.unobserve(e.target);
          }
        });
      },
      { threshold: 0.12, rootMargin: "0px 0px -8% 0px" }
    );
    document.querySelectorAll(".hm-reveal:not(.is-visible)").forEach((el) => io.observe(el));
    requestAnimationFrame(showIfInView);
    // バックグラウンドタブで開かれた場合、IO/rAFは動かない。可視化時に取りこぼしを表示する
    document.addEventListener("visibilitychange", showIfInView);
    // 最終保険: 何らかの理由で発火しなくても、画面内の要素は必ず表示する
    const timer = setTimeout(showIfInView, 2500);
    return () => {
      io.disconnect();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", showIfInView);
    };
  }, [screen, simIntent]);

  const showPrompt = resultOpen && clinicPromptVisible && (clinicPromptInline || !offerCardVisible);
  const showSticky = resultOpen && !offerCardVisible && !clinicPromptVisible;

  // 回答欄から代替候補まで固定表示を重ねない。広告の実表示は各要素で別に判定。
  useEffect(() => {
    const el = offerCardRef.current;
    if (!resultOpen || !el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((entries) => {
      setOfferCardVisible(entries[entries.length - 1].isIntersecting);
    });
    io.observe(el);
    return () => io.disconnect();
  }, [resultOpen]);

  React.useLayoutEffect(() => { questionViews.current.clear(); }, [photoRevision]);
  useResultImpression(areaQuestionRef, resultOpen && `area:${photoRevision}`, () => {
    if (questionViews.current.has("area")) return;
    questionViews.current.add("area");
    track("result_area_question_view", { source_page: "simulator", placement: "result_area_question" });
  });
  useResultImpression(umedaButtonRef, resultOpen && pick && `${photoRevision}:${pick.key}`, () => {
    if (questionViews.current.has(pick.key)) return;
    questionViews.current.add(pick.key);
    track("umeda_pick_view", { ...umedaParams(pick), placement: "result_umeda_pick" });
  });

  // 監視対象はリンク自体。選択変更時は監視を更新し、同じ写真・地域・位置では再送しない。
  const guidePlacement = showGinzaGuide ? "result_ginza_detail" : "result_primary";
  const guideKey = resultOpen && (showGinzaGuide || isGinzaUrgent || isOsaka)
    ? areaPreference + ":" + guidePlacement : null;
  useResultImpression(areaGuideRef, guideKey && [guideKey, method, timing].join(":"), () => {
    if (viewedAreaGuides.current.has(guideKey)) return;
    viewedAreaGuides.current.add(guideKey);
    track("result_area_guide_view", areaGuideParams(guidePlacement));
  });

  useResultImpression(primaryCardRef, resultOpen && !comparisonOnly && recommendedOffer.offerId, () => {
    if (impressedOffers.current.has(recommendedOffer.offerId)) return;
    impressedOffers.current.add(recommendedOffer.offerId);
    track("offer_impression", offerParams(recommendedOffer, "result_primary"));
  });

  useResultImpression(promptElementRef, showPrompt && promptType, () => {
    if (!promptViewedRef.current) {
      promptViewedRef.current = true;
      track("clinic_prompt_view", promptPayload({ destination_type: promptType }));
      if (typeof window.clarity === "function") window.clarity("event", "clinic_prompt_view");
    }
    if (promptOffer && !clinicPromptOfferImpressionRef.current) {
      clinicPromptOfferImpressionRef.current = true;
      track("offer_impression", offerParams(promptOffer, CLINIC_PROMPT_CONFIG.originPlacement));
    }
  });

  // 補足枠は他のおすすめ表示とは別に、実際に画面内へ入ったときだけ記録する。
  useEffect(() => {
    const el = selfCareOfferRef.current;
    if (!WHITE_MEDICAL_CLEAR.href || screen !== "sim" || editMode !== "compare" || method !== "self" || !imgSrc || !el || selfCareOfferImpressedRef.current || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting) && !selfCareOfferImpressedRef.current) {
        selfCareOfferImpressedRef.current = true;
        track("offer_impression", offerParams(WHITE_MEDICAL_CLEAR, "result_self_care"));
        io.disconnect();
      }
    }, { threshold: 0.35 });
    io.observe(el);
    return () => io.disconnect();
  }, [screen, editMode, imgSrc, method, timing, sessions, startShade, shadeIdx, recommendationRule, selectedAreaGroup]); // eslint-disable-line react-hooks/exhaustive-deps

  /* --- 描画 --- */
  const cacheRef = useRef({ key: "" }); // before/after のキャッシュ(スライダー操作の軽量化)

  const render = useCallback(() => {
    const canvas = canvasRef.current;
    const img = imgRef.current;
    if (!canvas || !img) return;
    try {
    const maxW = 640;
    const scale = Math.min(1, maxW / img.width);
    const w = Math.round(img.width * scale);
    const h = Math.round(img.height * scale);
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");

    // エリア調整モード: 原画+楕円ガイドのみ描画(白色化計算をスキップしてドラッグを滑らかに)
    if (editMode === "area") {
      ctx.drawImage(img, 0, 0, w, h);
      ctx.save();
      ctx.strokeStyle = "#C0913C";
      ctx.lineWidth = Math.max(2, w / 240);
      ctx.setLineDash([8, 6]);
      ctx.beginPath();
      ctx.ellipse(mouth.cx * w, mouth.cy * h, Math.max(8, mouth.r * w), Math.max(6, mouth.r * w * 0.55), 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
      return;
    }

    // 比較モード: before/after を一度だけ計算してキャッシュ。スライダー移動時は合成のみ
    const key = `${w}x${h}|${intensity.toFixed(4)}|${mouth.cx.toFixed(3)},${mouth.cy.toFixed(3)},${mouth.r.toFixed(3)}|${imgSrc ? imgSrc.length : 0}`;
    if (cacheRef.current.key !== key) {
      ctx.drawImage(img, 0, 0, w, h);
      const before = ctx.getImageData(0, 0, w, h);
      const after = ctx.createImageData(w, h);
      applyWhitening(before, after, intensity, w, h, mouth);
      const bc = document.createElement("canvas"); bc.width = w; bc.height = h;
      bc.getContext("2d").putImageData(before, 0, 0);
      const ac = document.createElement("canvas"); ac.width = w; ac.height = h;
      ac.getContext("2d").putImageData(after, 0, 0);
      cacheRef.current = { key, bc, ac };
    }
    const { bc, ac } = cacheRef.current;
    // 左=Before / 右=After をスライダー位置で分割
    ctx.drawImage(bc, 0, 0);
    const sx = Math.round(w * split);
    if (sx < w) ctx.drawImage(ac, sx, 0, w - sx, h, sx, 0, w - sx, h);
    // 分割線
    ctx.fillStyle = "rgba(255,255,255,0.9)";
    ctx.fillRect(sx - 1, 0, 2, h);
    } catch (err) {
      setImgStatus("画像の処理中にエラーが発生しました。別の写真でお試しください。");
    }
  }, [intensity, split, mouth, editMode, imgSrc]);

  useEffect(() => { render(); }, [render, imgSrc]);

  /* --- 口元自動検出(結果はユーザーが枠を動かしていない場合のみ反映) --- */
  const autoDetectMouth = (imgEl) => {
    const seq = ++detectSeqRef.current;
    userMovedRef.current = false;
    setDetecting(true);
    setDetectMsg("");
    detectMouthRegion(imgEl)
      .then((region) => {
        if (detectSeqRef.current !== seq) return; // 別の画像に切り替わった
        if (region && !userMovedRef.current) {
          setMouth({ cx: region.cx, cy: region.cy, r: region.r });
          setDetectMsg("口元を自動検出しました。枠のドラッグやスライダーで微調整できます");
          track("sim_autodetect", { result: "ok", padded: !!region.padded });
        } else if (!region) {
          setDetectMsg("自動検出できませんでした。金色の枠を口元に合わせてください");
          track("sim_autodetect", { result: "not_found" });
        }
      })
      .catch(() => {
        if (detectSeqRef.current !== seq) return;
        setDetectMsg("自動検出を利用できない環境のため、枠を手動で合わせてください");
        track("sim_autodetect", { result: "error" });
      })
      .finally(() => {
        if (detectSeqRef.current === seq) setDetecting(false);
      });
  };

  /* --- 画像読み込み --- */
  const loadFile = (f) => {
    if (!f) return;
    setImgStatus("読み込み中…");
    const reader = new FileReader();
    reader.onerror = () => setImgStatus("ファイルを読み込めませんでした。別の写真でお試しください。");
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        resetPromptForImage();
        imgRef.current = img;
        setImgStatus("");
        stopCamera();
        setEditMode("area");
        setMouth({ cx: 0.5, cy: 0.62, r: 0.16 });
        setImgSrc(reader.result);
        track("sim_photo_loaded", {
          ...entryContextRef.current, input_method: "upload", source_page: "simulator",
          funnel_version: FUNNEL_VERSION,
        });
        autoDetectMouth(img);
      };
      img.onerror = () =>
        setImgStatus("この画像形式を表示できませんでした(iPhoneのHEIC形式の可能性)。スクリーンショットを撮ってその画像を選ぶか、設定→カメラ→フォーマットを「互換性優先」にして撮影し直すと読み込めます。");
      img.src = reader.result;
    };
    reader.readAsDataURL(f);
  };

  const onFile = (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) track("sim_photo_selected", {
      ...entryContextRef.current, input_method: "upload", source_page: "simulator",
      funnel_version: FUNNEL_VERSION,
    });
    loadFile(f);
    e.target.value = ""; // 同じファイルの再選択を許可
  };

  /* --- カメラ --- */
  const startCamera = async () => {
    setCamError("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user" }, audio: false,
      });
      streamRef.current = stream;
      setCameraOn(true);
      setTimeout(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.play();
        }
      }, 50);
    } catch (err) {
      setCamError("カメラを起動できませんでした。画像アップロードをご利用ください。");
    }
  };

  const stopCamera = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setCameraOn(false);
  };

  const capture = () => {
    const v = videoRef.current;
    if (!v) return;
    const tmp = document.createElement("canvas");
    tmp.width = v.videoWidth;
    tmp.height = v.videoHeight;
    const ctx = tmp.getContext("2d");
    // インカメラは左右反転して保存
    ctx.translate(tmp.width, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(v, 0, 0);
    const url = tmp.toDataURL("image/jpeg", 0.92);
    const img = new Image();
    img.onload = () => {
      resetPromptForImage();
      imgRef.current = img;
      setEditMode("area");
      setMouth({ cx: 0.5, cy: 0.62, r: 0.16 });
      setImgSrc(url);
      stopCamera();
      track("sim_photo_selected", {
        ...entryContextRef.current, input_method: "camera", source_page: "simulator",
        funnel_version: FUNNEL_VERSION,
      });
      track("sim_photo_loaded", {
        ...entryContextRef.current, input_method: "camera", source_page: "simulator",
        funnel_version: FUNNEL_VERSION,
      });
      autoDetectMouth(img);
    };
    img.src = url;
  };

  useEffect(() => () => stopCamera(), []);

  /* --- キャンバス上のドラッグ操作(モード別) --- */
  const xyFromEvent = (e) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0.5, y: 0.5 };
    const rect = canvas.getBoundingClientRect();
    const px = (e.touches ? e.touches[0].clientX : e.clientX) - rect.left;
    const py = (e.touches ? e.touches[0].clientY : e.clientY) - rect.top;
    return {
      x: Math.max(0.02, Math.min(0.98, px / rect.width)),
      y: Math.max(0.02, Math.min(0.98, py / rect.height)),
    };
  };
  const dragOffRef = useRef({ dx: 0, dy: 0 }); // 掴んだ位置と枠中心のズレを保持(相対ドラッグ)
  const applyPointer = (e) => {
    const p = xyFromEvent(e);
    if (editMode === "area") {
      setMouth((prev) => ({
        ...prev,
        cx: Math.max(0.02, Math.min(0.98, p.x + dragOffRef.current.dx)),
        cy: Math.max(0.02, Math.min(0.98, p.y + dragOffRef.current.dy)),
      }));
    } else {
      splitRef.current = p.x;
      setSplit(p.x);
    }
  };
  const onDown = (e) => {
    dragRef.current = true;
    if (editMode === "compare") splitDragStartRef.current = splitRef.current;
    if (editMode === "area") {
      userMovedRef.current = true; // 手動調整が始まったら自動検出結果で上書きしない
      const canvas = canvasRef.current;
      const p = xyFromEvent(e);
      let inside = false;
      if (canvas && canvas.width && canvas.height) {
        // 枠(楕円)の内側を掴んだ場合は、掴んだ位置からの相対移動にする(中心がタップ位置へ飛ばないように)
        const aspect = canvas.width / canvas.height;
        const rx = Math.max(0.02, mouth.r);
        const ry = Math.max(0.02, mouth.r * 0.55 * aspect);
        const dx = (p.x - mouth.cx) / rx;
        const dy = (p.y - mouth.cy) / ry;
        inside = dx * dx + dy * dy <= 1.4; // 枠の少し外側までつかめる
      }
      dragOffRef.current = inside ? { dx: mouth.cx - p.x, dy: mouth.cy - p.y } : { dx: 0, dy: 0 };
    }
    applyPointer(e);
  };
  const onMove = (e) => { if (dragRef.current) applyPointer(e); };
  const onUp = () => {
    const wasCompareDrag = dragRef.current && editMode === "compare";
    dragRef.current = false;
    if (wasCompareDrag && Math.abs(splitRef.current - splitDragStartRef.current) > 0.01) {
      const now = promptNow();
      // 一つのドラッグを mouse/touch 両方の終了イベントで二重計上しない。
      if (now - lastCompareDragRef.current > 180) {
        lastCompareDragRef.current = now;
        notePromptInteraction();
      }
    }
  };

  /* 仕上がり目標(シェードidx)から方式・回数の目安を自動セット */
  const applyGoal = (goalIdx, goalName) => {
    // 現在の方式で到達できない場合はオフィスへ(例: セルフでB1)
    const target = (m.maxIdx ?? 6) >= goalIdx ? m : METHODS[0];
    let need = 6;
    for (let n = 1; n <= 6; n++) {
      const raw = Math.min(0.85, 1 - Math.pow(1 - target.perSession, n));
      const cap = Math.min(raw, ((target.maxIdx ?? 6) - startShade) / 7);
      if (Math.min(target.maxIdx ?? 6, startShade + Math.round(cap * 7)) >= goalIdx) { need = n; break; }
    }
    const didChange = target.id !== method || need !== sessions;
    setMethod(target.id);
    setSessions(need);
    if (didChange) notePromptInteraction();
    track("sim_goal", { goal: goalName, method: target.id, sessions: need });
  };

  const selectResultMethod = (nextMethod) => {
    if (nextMethod === method) return;
    setMethod(nextMethod);
    notePromptInteraction();
  };
  const changeResultSessions = (nextSessions) => {
    if (nextSessions === sessions) return;
    setSessions(nextSessions);
    notePromptInteraction();
  };
  const selectResultStartShade = (nextShade) => {
    if (nextShade === startShade) return;
    setStartShade(nextShade);
    notePromptInteraction();
  };

  const goSim = (placement) => {
    openSimulator({ entry_point: "home_cta", placement });
  };

  const renderClinicPrompt = (inline = false) => {
    if (!CLINIC_PROMPT_CONFIG.enabled || !showPrompt) return null;
    const isSelf = method === "self";
    const title = isHomeGuide ? "ホームの費用" : isOsaka ? osakaTitle
      : isSelf ? "歯科医院でのホワイトニングも比較しますか？" : "通える歯科医院・料金を見てみませんか？";
    const body = isHomeGuide ? "マウスピースや薬剤の費用、追加購入の条件を確認できます。"
      : isSelf
        ? "セルフケアと、歯科医院で行う方式の違い・料金を、通えるエリアから確認できます。"
        : "通えるエリアから初回料金・アクセス・予約条件を比較できます。";
    return (
      <aside
        aria-live="polite"
        ref={promptElementRef}
        aria-label="歯科医院・料金のご案内"
        className="hm-results"
        style={{
          ...(inline ? { marginTop: 18 } : { position: "fixed", left: 12, right: 12, bottom: "calc(12px + env(safe-area-inset-bottom))", zIndex: 60, maxHeight: "65dvh", overflowY: "auto", boxSizing: "border-box" }),
          maxWidth: 420,
          margin: inline ? "18px auto 0" : "0 auto",
          background: C.card,
          border: `1px solid ${C.goldLight}`,
          borderRadius: 16,
          boxShadow: "0 12px 32px rgba(43,36,26,0.18)",
          padding: "14px 14px 12px",
          color: C.ink,
        }}
      >
        <button
          type="button"
          aria-label="案内を閉じる"
          onClick={closeClinicPrompt}
          style={{ float: "right", width: 44, height: 44, margin: "-8px -8px 0 8px", border: "none", borderRadius: 999, background: "transparent", color: C.sub, fontSize: 24, lineHeight: 1 }}
        >
          ×
        </button>
        <div style={{ fontSize: ".875rem", color: "var(--text-muted)", margin: "0 38px 10px 0" }}>広告（アフィリエイト広告を含みます）</div>
        <h2 className="hm-result-heading">{promptOffer ? promptOffer.name : title}</h2>
        {isOsaka ? <UmedaSummary method={method} compact /> : promptOffer ? (
          <div style={{ marginBottom: 16 }}>
            <div>東京・銀座｜通院＋自宅ケア</div>
            <strong style={{ color: "var(--link)", fontSize: "1.125rem" }}>{promptOffer.price}</strong>
          </div>
        ) : <p style={{ margin: "0 0 16px" }}>{body}</p>}
        <a
          href={promptDestination}
          target="_blank"
          rel="noopener"
          onClick={selectPromptDestination}
          className="hm-result-cta"
        >
          {isHomeGuide ? homeGuideLabel : isOsaka ? osakaCta : promptOffer ? "医院の詳細・料金を見る" : "エリア・料金から探す"}
        </a>
        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: "0 10px", marginTop: 8 }}>
          <button type="button" onClick={continueSimulationFromPrompt} style={{ border: "none", padding: 0, minHeight: 44, background: "transparent", color: "var(--link)", fontSize: "1rem", fontWeight: 700, textDecoration: "underline" }}>シミュレーターに戻る</button>
          <a href="/editorial-policy.html" onClick={() => trackEditorialPolicyClick("result_engagement_prompt")} style={{ color: "var(--text-muted)", fontSize: ".875rem", padding: "10px 0" }}>掲載・比較ポリシー</a>
        </div>
      </aside>
    );
  };

  /* ================= UI ================= */
  const font = { fontFamily: "'Zen Kaku Gothic New','Hiragino Kaku Gothic ProN','Noto Sans JP',sans-serif" };

  return (
    <div style={{ ...font, background: C.bg, minHeight: "100vh", color: C.ink }}>
      <style>{`
        button { cursor: pointer; font-family: inherit; }
        button:focus-visible { outline: 3px solid ${C.goldLight}; outline-offset: 2px; }
        .hm-results { --text-muted: #5e544a; --link: #795019; color: ${C.ink}; font-size: 1rem; line-height: 1.65; overflow-wrap: anywhere; }
        .hm-results :is(button, a):focus-visible { outline: 3px solid #704812; outline-offset: 3px; }
        .hm-match { margin: 10px 0 44px; padding: 16px 0 0; border-top: 1px solid #dfd3bf; }
        .hm-match-title { margin: 0 0 18px; text-align: center; line-height: 1.45; font-size: 1.375rem; }
        .hm-match-title span { display: flex; align-items: center; justify-content: center; gap: 12px; margin-bottom: 6px; color: var(--link); font-size: 1rem; }
        .hm-match-title span::before, .hm-match-title span::after { content: ""; width: 32px; height: 1px; background: #c7a86e; }
        .hm-question { display: flex; align-items: center; gap: 10px; margin: 0 0 8px; font-size: 1.125rem; line-height: 1.5; }
        .hm-question span { display: grid; place-items: center; flex: none; width: 1.75em; height: 1.75em; border-radius: 50%; font-size: 1rem; color: var(--link); background: #f4e7cc; }
        .hm-question span[data-done=true] { background: #805617; color: white; }
        .hm-match .hm-choices + .hm-question { margin-top: 18px; }
        .hm-photo-tools { margin: 26px 0 0; border-top: 1px solid #dfd3bf; }
        .hm-photo-tools summary { padding: 14px 0; color: var(--text-muted); font-weight: 600; cursor: pointer; }
        .hm-photo-tools button { background: transparent; border: 1px solid #b49c76; border-radius: 12px; color: var(--link); padding: 12px; min-height: 48px; flex: 1 1 8em; font-size: 1rem; font-weight: 700; }
        .hm-choices { display: flex; flex-wrap: wrap; gap: 10px; }
        .hm-choices button { flex: 1 1 5.3em; min-height: 50px; border: 1px solid #ccbda6; background: white; border-radius: 12px; padding: 10px 4px; color: inherit; font-size: 1rem; line-height: 1.5; font-weight: 700; }
        .hm-choices button[aria-pressed=true] { background: #f9eed7; color: #68420a; border-color: #965e0c; box-shadow: inset 0 0 0 1px #965e0c; }
        .hm-result-heading { font-size: 1.25rem; line-height: 1.5; margin: 0 0 12px; font-weight: 700; }
        .hm-result-card { background: #fff; border-radius: 20px; padding: 24px clamp(16px,5vw,32px); box-shadow: 0 5px 24px #5032120a; }
        .hm-result-cta { display: block; text-align: center; font-size: 1.0625rem; line-height: 1.5; font-weight: 700; padding: 15px 10px; border-radius: 14px; color: #fff; background: #86591e; text-decoration: none; }
        .hm-result-cta:hover { background: #704812; }
        .hm-result-detail { color: var(--link); text-underline-offset: 4px; font-weight: 700; font-size: 1rem; display: block; text-align: center; padding: 12px 0; }
        .hm-result-ginza { display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 14px; text-align: left; padding: 4px 0; text-decoration: none; }
        .hm-result-ginza img { width: clamp(72px, 22vw, 108px); aspect-ratio: 1.2; height: auto; border-radius: 12px; object-fit: cover; }
        .hm-result-ginza span span { display: block; margin-top: 6px; text-decoration: underline; }
        .hm-priorities { flex-direction: column; }
        .hm-priorities button { flex: auto; padding: 11px 14px; display:flex; align-items:center; text-align:left; gap:12px; }
        .hm-priorities button::before { content:""; flex:none; width:16px; height:16px; border-radius:50%; box-shadow:0 0 0 1px #a08d72; }
        .hm-priorities button[aria-pressed=true]::before { background:#86591e; border:3px solid white; box-sizing:border-box; }
        .hm-pick { text-align:center; background:white; padding:0 0 20px; margin:0 0 12px; border-radius:20px; overflow:hidden; }
        .hm-pick img { width:100%; height:clamp(130px,38vw,210px); object-fit:cover; }
        .hm-pick h3 { margin:18px 8px 8px; font-size:1.25rem; line-height:1.45; text-wrap:balance; }
        .hm-pick strong { display:block; color:var(--link); font-size:1.125rem; }
        .hm-pick p { text-align:left; line-height:1.7; margin:12px 20px 18px; }
        .hm-pick a { margin:0 16px; padding:15px 8px; color:white; background:#86591e; border-radius:14px; text-decoration:none; }
        .hm-umeda { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 5.5em), 1fr)); gap: 16px 12px; list-style: none; padding: 0; margin: 0; text-align: center; line-height: 1.5; }
        .hm-umeda img { display: block; width: 100%; height: clamp(76px, 21vw, 112px); object-fit: cover; border-radius: 12px; margin: 0 0 10px; }
        .hm-umeda strong { display: block; font-size: 1.125rem; }
        .hm-umeda span { display: block; color: var(--link); font-weight: 700; margin-top: 4px; }
        .hm-umeda-compact img { height: 54px; margin-bottom: 6px; }
        .hm-umeda-compact span { font-size: .9375rem; }
        .hm-container { max-width: 1080px; margin: 0 auto; padding: 0 20px; }
        .hm-hero { display: grid; grid-template-areas: 'copy' 'visual' 'action'; gap: 14px; padding: 24px 0 30px; }
        .hm-hero-copy { grid-area: copy; }
        .hm-hero-visual { grid-area: visual; min-width: 0; }
        .hm-hero-action { grid-area: action; }
        .hm-hero-card { display: block; width: 100%; padding: 0; text-align: left; overflow: hidden; position: relative; border: 5px solid #fff; border-radius: 20px; background: #fff; box-shadow: 0 16px 42px rgba(86,62,36,.13); }
        .hm-hero-photo { display: block; width: 100%; aspect-ratio: 1.7; object-fit: cover; object-position: 70% 37%; }
        .hm-hero-tag { position: absolute; top: 10px; left: 10px; background: rgba(255,255,255,.96); padding: 6px 10px; border-radius: 999px; font-size: 11px; font-weight: 800; color: #6b5845; }
        .hm-hero-control { display: block; padding: 9px 14px 10px; background: #fff; }
        .hm-hero-control-title { display: flex; justify-content: space-between; gap: 10px; font-size: 11px; font-weight: 800; color: #594f44; }
        .hm-hero-track { display: block; height: 4px; background: #e8ddce; border-radius: 6px; margin: 10px 4px 4px; position: relative; }
        .hm-hero-track::before { content: ''; display: block; height: 100%; width: 55%; background: #c69250; border-radius: 6px; }
        .hm-hero-track::after { content: ''; position: absolute; left: 55%; top: 50%; width: 14px; height: 14px; border-radius: 50%; background: #fff; border: 3px solid #ae7837; transform: translate(-50%, -50%); }
        .hm-hero-hint { display: block; margin-top: 7px; color: #805628; text-align: center; font-size: 12px; font-weight: 700; }
        .hm-steps { display: grid; grid-template-columns: 1fr; gap: 12px; }
        .hm-step-card { display: flex; align-items: center; width: 100%; text-align: left; font: inherit; padding: 0; }
        .hm-step-image { width: 112px; height: 96px; flex: none; object-fit: cover; }
        .hm-clinics { display: grid; grid-template-columns: 1fr; gap: 12px; }
        .hm-step-card { transition: transform .18s ease; }
        /* クリック可能なカード。押せることが伝わるよう、押下時に少し沈ませる */
        .hm-clickcard { transition: transform .15s ease, box-shadow .15s ease; }
        .hm-clickcard:active { transform: scale(0.985); }
        @media (hover: hover) { .hm-clickcard:hover { box-shadow: 0 8px 22px rgba(43,36,26,0.10); } }
        .hm-cta { position: relative; overflow: hidden; }
        .hm-cta::after { content: ""; position: absolute; top: 0; bottom: 0; left: 0; width: 42%;
          background: linear-gradient(90deg, transparent, rgba(255,255,255,0.5), transparent);
          animation: hmShine 2.6s ease-in-out infinite; }
        .hm-sparkle { position: absolute; pointer-events: none; animation: hmFloat 2.8s ease-in-out infinite alternate; }
        @keyframes hmShine { 0% { transform: translateX(-130%) skewX(-20deg); } 55%, 100% { transform: translateX(280%) skewX(-20deg); } }
        @keyframes hmFloat { from { transform: translateY(0) rotate(-4deg); } to { transform: translateY(-9px) rotate(6deg); } }

        /* スクロール演出。⚠️ 既定は「表示」。JSが動く環境でのみ body.hm-anim を付けて隠す
           (プログレッシブ・エンハンスメント)。JS不達・IO未対応・バックグラウンドタブでも
           コンテンツが消えないようにするための設計なので、既定値を opacity:0 に戻さないこと。 */
        .hm-underline { position: relative; }
        .hm-underline::after { content: ""; position: absolute; left: 0; bottom: -6px; height: 2px; width: 44px;
          background: linear-gradient(90deg, ${C.gold}, ${C.goldLight}); }
        .hm-anim .hm-reveal { opacity: 0; transform: translateY(20px); will-change: opacity, transform;
          transition: opacity .65s cubic-bezier(.22,.7,.3,1), transform .65s cubic-bezier(.22,.7,.3,1); }
        .hm-anim .hm-reveal.is-visible { opacity: 1; transform: none; }
        .hm-anim .hm-underline::after { width: 0; transition: width .8s cubic-bezier(.22,.7,.3,1) .15s; }
        .hm-anim .hm-reveal.is-visible .hm-underline::after,
        .hm-anim .hm-underline.is-visible::after { width: 44px; }
        @media (prefers-reduced-motion: reduce) {
          .hm-anim .hm-reveal { opacity: 1 !important; transform: none !important; transition: none !important; }
          .hm-anim .hm-underline::after { width: 44px !important; transition: none !important; }
          .hm-cta::after { animation: none !important; }
          .hm-sparkle { animation: none !important; }
        }
        @media (min-width: 880px) {
          .hm-hero { grid-template-columns: 1.05fr .95fr; grid-template-areas: 'copy visual' 'action visual'; column-gap: 52px; row-gap: 0; padding: 44px 0 50px; }
          .hm-hero-copy { align-self: end; }
          .hm-hero-action { align-self: start; }
          .hm-hero-visual { align-self: center; }
          .hm-steps { grid-template-columns: repeat(3, 1fr); gap: 14px; }
          .hm-step-card { display: block; }
          .hm-step-image { width: 100%; height: auto; aspect-ratio: 16 / 9; }
          .hm-clinics { grid-template-columns: repeat(2, 1fr); gap: 12px; }
          .hm-step-card:hover { transform: translateY(-4px); }
        }
      `}</style>

      {/* ---------- ヘッダー(sticky) ---------- */}
      <header style={{ position: "sticky", top: 0, zIndex: 40, background: "rgba(250,247,241,0.92)", backdropFilter: "blur(8px)", borderBottom: `1px solid ${C.line}` }}>
        <div className="hm-container" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "14px 20px" }}>
          <a
            href="/"
            onClick={(e) => { e.preventDefault(); stopCamera(); setScreen("home"); window.scrollTo(0, 0); }}
            aria-label="トップページへ戻る"
            style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, textDecoration: "none", cursor: "pointer" }}
          >
            {LOGO_SRC ? (
              <img src={LOGO_SRC} alt="ハミュレーション — 歯の未来をシミュレーション" style={{ height: 30, width: "auto", maxWidth: "55vw", display: "block", objectFit: "contain" }} />
            ) : (
              <div style={{ fontFamily: SERIF, fontWeight: 700, fontSize: 20, letterSpacing: 1, color: C.gold }}>ハミュレーション</div>
            )}
          </a>
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexShrink: 0 }}>
            <a href="https://column.hamulation.com/" style={{ fontSize: 11, fontWeight: 700, color: C.goldDark, textDecoration: "none", background: C.card, border: `1px solid ${C.goldLight}`, borderRadius: 999, padding: "7px 14px", whiteSpace: "nowrap" }}>📖 コラム</a>
            {screen === "home" && (
              <button
                onClick={() => goSim("header_cta")}
                style={{ fontSize: 11, background: C.champagne, color: C.goldDark, borderRadius: 999, padding: "7px 14px", fontWeight: 700, border: `1px solid ${C.goldLight}` }}
              >
                ✨ 無料で試す
              </button>
            )}
          </div>
        </div>
      </header>

      {screen === "home" && (
        <main>
          {/* ---------- ヒーロー(FV圧縮版) ---------- */}
          <div className="hm-container">
            <section className="hm-hero">
              <div className="hm-hero-copy">
                <div style={{ fontSize: 11, fontWeight: 800, letterSpacing: 1.5, color: C.goldDark, marginBottom: 10 }}>
                  歯のホワイトニング・シミュレーター
                </div>
                <h1 style={{ fontFamily: SERIF, fontSize: "clamp(25px, 3.4vw, 36px)", fontWeight: 600, lineHeight: 1.42, letterSpacing: 1, margin: "0 0 10px" }}>
                  自分の写真で、<br />歯の白さをシミュレーション。
                </h1>
                <p style={{ fontSize: 14, color: C.sub, lineHeight: 1.85, margin: 0 }}>
                  ホワイトニング後の口元を、あなたの写真でイメージ。気になる白さを、気軽に比べてみませんか。
                </p>
              </div>
              {HERO_SRC && (
                <div className="hm-hero-visual">
                  <button type="button" className="hm-hero-card" onClick={() => goSim("hero_image")} aria-label="自分の写真でシミュレーションを始める">
                    <img className="hm-hero-photo" src={HERO_SRC} alt="" />
                    <span className="hm-hero-tag">シミュレーターの操作イメージ</span>
                    <span className="hm-hero-control" aria-hidden="true">
                      <span className="hm-hero-control-title"><span>白さのイメージを比較</span><span>画面イメージ</span></span>
                      <span className="hm-hero-track" />
                      <span className="hm-hero-hint">画像をタップして試す</span>
                    </span>
                  </button>
                  <p style={{ fontSize: 11, color: C.sub, lineHeight: 1.6, margin: "7px 2px 0" }}>※画像・スライダーは画面構成のイメージです。実際の施術効果を示すものではありません。</p>
                </div>
              )}
              <div className="hm-hero-action">
                <button
                  type="button"
                  className="hm-cta"
                  onClick={() => goSim("hero_cta")}
                  style={{
                    width: "100%", maxWidth: 400, border: "none",
                    background: `linear-gradient(135deg, ${C.gold}, ${C.goldDark})`,
                    borderRadius: 999, padding: "17px 28px", color: "#fff",
                    fontWeight: 900, fontSize: 15.5, letterSpacing: 1, marginTop: 4,
                    boxShadow: "0 8px 24px rgba(192,145,60,0.4)",
                  }}
                >
                  自分の写真で試す（無料）
                </button>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10, maxWidth: 400 }}>
                  {["登録不要", "写真は端末内で処理", "アプリ不要"].map((t) => (
                    <span key={t} style={{ fontSize: 10.5, fontWeight: 700, color: C.sub, background: C.card, border: `1px solid ${C.line}`, borderRadius: 999, padding: "4px 10px" }}>✓ {t}</span>
                  ))}
                </div>
              </div>
            </section>
          </div>

          {/* ---------- 使い方3ステップ ---------- */}
          <section style={{ background: C.champagne, borderTop: `1px solid ${C.line}`, borderBottom: `1px solid ${C.line}`, padding: "24px 0 28px" }}>
            <div className="hm-container">
              <div style={{ display: "flex", alignItems: "baseline", gap: 12, marginBottom: 14, flexWrap: "wrap" }}>
                <h2 className="hm-underline hm-reveal" style={{ fontFamily: SERIF, fontSize: 20, fontWeight: 600, letterSpacing: 1, margin: 0 }}>使い方は、3ステップ</h2>
                <span style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 2, color: C.goldDark }}>HOW TO USE</span>
                <button
                  onClick={() => goSim("howto_cta")}
                  style={{ marginLeft: "auto", border: `1.5px solid ${C.gold}`, background: C.card, color: C.goldDark, fontWeight: 900, fontSize: 12, borderRadius: 999, padding: "8px 20px", letterSpacing: 1 }}
                >
                  さっそく試す →
                </button>
              </div>
              <div className="hm-steps">
                {HOWTO_STEPS.map((s, i) => (
                  <button type="button" key={s.title} className="hm-step-card hm-reveal" onClick={() => goSim(`howto_step_${i + 1}`)} style={{ background: C.card, borderRadius: 16, overflow: "hidden", border: `1px solid ${C.line}`, cursor: "pointer", transitionDelay: `${i * 90}ms` }}>
                    <img className="hm-step-image" src={s.img} alt="" loading="lazy" />
                    <div style={{ padding: "10px 14px 14px", display: "flex", gap: 10, alignItems: "flex-start" }}>
                      <div style={{ flexShrink: 0, width: 26, height: 26, borderRadius: 999, background: `linear-gradient(135deg, ${C.gold}, ${C.goldDark})`, color: "#fff", fontSize: 12, fontWeight: 900, display: "flex", alignItems: "center", justifyContent: "center", marginTop: 2 }}>{i + 1}</div>
                      <div>
                        <div style={{ fontFamily: SERIF, fontSize: 15, fontWeight: 600, marginBottom: 3 }}>{s.title}</div>
                        <p style={{ fontSize: 11.5, color: C.sub, lineHeight: 1.7, margin: 0 }}>{s.desc}</p>
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          </section>

          {/* ---------- 提携クリニック(アフィリエイト) ---------- */}
          <div id="hm-clinics" className="hm-container" style={{ paddingTop: 26, paddingBottom: 40 }}>
            <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginBottom: 14, flexWrap: "wrap" }}>
              <h2 style={{ fontFamily: SERIF, fontSize: 20, fontWeight: 600, letterSpacing: 1, margin: 0 }}>ホワイトニング対応クリニック</h2>
            </div>
            <div style={{ display: "flex", alignItems: "baseline", flexWrap: "wrap", gap: "4px 10px", margin: "-4px 0 14px", padding: "9px 11px", border: `1px solid ${C.line}`, borderRadius: 10, background: C.champagne, color: C.ink, fontSize: 12, fontWeight: 700, lineHeight: 1.65 }}>
              <span>広告（アフィリエイト広告を含みます）</span>
              <a href="/editorial-policy.html" onClick={() => trackEditorialPolicyClick("clinic_list_disclosure")} style={{ color: C.goldDark, fontWeight: 900, textUnderlineOffset: 2 }}>掲載・比較ポリシー</a>
            </div>

            {simIntent && (
              <p style={{ fontSize: 12, color: C.ink, lineHeight: 1.8, background: C.champagne, border: `1px solid ${C.goldLight}`, borderRadius: 12, padding: "10px 14px", margin: "0 0 14px" }}>
                シミュレーションで選んだ <b>{simIntent.methodLabel}ホワイトニング</b>(「{simIntent.shade}」相当の白さイメージ)に対応した方式のお店を優先して表示しています。実際の効果や到達シェードは歯の状態により異なります。
              </p>
            )}

            {/* 方式ごとにグループ分けして表示(該当案件がないグループは非表示)。
                simIntentがある場合は、選んだ方式のグループを先頭に出す。 */}
            {[...CLINIC_GROUPS]
              .sort((a, b) => {
                if (!simIntent) return 0;
                return (b.key === simIntent.method ? 1 : 0) - (a.key === simIntent.method ? 1 : 0);
              })
              .map((g) => {
                const items = AFFILIATES
                  .filter((c) => c.methods.includes(g.key))
                  .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
                if (items.length === 0) return null;
                const groupMatched = simIntent ? g.key === simIntent.method : false;
                return (
                  <details key={g.key} open={simIntent ? groupMatched : g.key === "office"} style={{ marginBottom: 14, background: C.card, border: `1px solid ${C.line}`, borderRadius: 16, padding: 12 }}>
                    <summary style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", cursor: "pointer", listStyle: "none", minHeight: 44 }}>
                      {METHOD_ICONS[g.key] && (
                        <img src={METHOD_ICONS[g.key]} alt="" aria-hidden="true" style={{ width: 26, height: 26 }} />
                      )}
                      <h3 style={{ fontFamily: SERIF, fontSize: 16.5, fontWeight: 600, margin: 0 }}>{g.label}</h3>
                      <span style={{ fontSize: 10.5, fontWeight: 700, color: C.goldDark, background: C.champagne, border: `1px solid ${C.line}`, borderRadius: 999, padding: "3px 10px" }}>{g.sub}</span>
                      {groupMatched && (
                        <span style={{ fontSize: 10, fontWeight: 900, color: "#fff", background: `linear-gradient(135deg, ${C.gold}, ${C.goldDark})`, borderRadius: 999, padding: "3px 10px" }}>あなたの選んだ方式</span>
                      )}
                      <span style={{ marginLeft: "auto", fontSize: 12, fontWeight: 700, color: C.goldDark }}>{items.length}件・一覧を開閉</span>
                    </summary>
                    <details style={{ margin: "0 0 10px", color: C.sub, fontSize: 12, lineHeight: 1.7 }}>
                      <summary style={{ cursor: "pointer", color: C.goldDark, fontWeight: 700 }}>この方式について</summary>
                      <p style={{ margin: "6px 0 0" }}>{g.desc}</p>
                    </details>
                    <div className="hm-clinics">
                      {items.map((c, ci) => (
                        // カード全体をクリック可能に(詳細ページへ)。カード内のリンク/ボタンは
                        // stopPropagation して二重発火を防ぐ。デッドクリック対策。
                        <div
                          key={c.name}
                          className="hm-reveal hm-clickcard"
                          onClick={() => { if (c.page) { track("clinic_page_view", { clinic: c.name, offer_id: c.offerId, position: "card_body" }); window.location.href = c.page; } }}
                          style={{ background: C.card, borderRadius: 18, padding: 18, border: groupMatched ? `2px solid ${C.gold}` : `1px solid ${C.line}`, transitionDelay: `${ci * 80}ms`, cursor: c.page ? "pointer" : "default" }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                            <img src={CLINIC_CARD_IMAGES[c.offerId]} alt="" loading="lazy" style={{ width: 96, height: 84, flexShrink: 0, objectFit: "cover", borderRadius: 11 }} />
                            <div style={{ minWidth: 0 }}>
                              <span style={{ display: "inline-block", fontSize: 11, fontWeight: 700, color: C.goldDark, background: C.champagne, border: `1px solid ${C.line}`, borderRadius: 8, padding: "3px 7px", marginBottom: 5 }}>{c.tag}</span>
                              <div style={{ fontSize: 15, lineHeight: 1.5, fontWeight: 700 }}>{c.name}</div>
                              <div style={{ fontSize: 12, color: C.sub, marginTop: 3, lineHeight: 1.5 }}>{c.area}</div>
                            </div>
                          </div>
                          <details onClick={(e) => e.stopPropagation()} style={{ fontSize: 12, lineHeight: 1.7, marginTop: 10 }}>
                            <summary style={{ cursor: "pointer", color: C.goldDark, fontWeight: 700 }}>特徴を確認</summary>
                            <p style={{ color: C.ink, margin: "6px 0 0" }}>{c.note}</p>
                          </details>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 14, gap: 10, flexWrap: "wrap" }}>
                            <div style={{ fontSize: 13.5, fontWeight: 900, color: C.goldDark }}>{offerPriceForMethod(c, g.key)}</div>
                            <a
                              href={c.href}
                              target="_blank"
                              rel="nofollow sponsored noopener"
                              onClick={(e) => { e.stopPropagation(); trackClinicListClick(c, g.key); }}
                              style={{ background: `linear-gradient(135deg, ${C.gold}, ${C.goldDark})`, color: "#fff", fontWeight: 900, fontSize: 12.5, borderRadius: 999, padding: "10px 20px", textDecoration: "none", boxShadow: "0 4px 12px rgba(192,145,60,0.3)" }}
                            >
                              {g.key === "self" ? "公式サイトを見る →" : "公式サイトで予約 →"}
                            </a>
                            <img src={c.pixel} alt="" width="1" height="1" style={{ border: 0, position: "absolute", opacity: 0 }} />
                          </div>
                          {c.page && (
                            <a href={c.page} onClick={(e) => { e.stopPropagation(); track("clinic_page_view", { clinic: c.name, offer_id: c.offerId, position: "text_link" }); }} style={{ display: "inline-block", marginTop: 10, fontSize: 11.5, fontWeight: 700, color: C.goldDark }}>
                              特徴・条件の詳細を見る →
                            </a>
                          )}
                        </div>
                      ))}
                    </div>
                  </details>
                );
              })}

            {/* ---------- 医院選びの3つの基準 ---------- */}
            <details className="hm-reveal" style={{ marginTop: 18, background: C.champagne, border: `1px solid ${C.line}`, borderRadius: 16, padding: "16px 18px" }}>
              <summary style={{ fontFamily: SERIF, fontSize: 15, fontWeight: 600, cursor: "pointer" }}>クリニック選びで見るべき3つのポイント</summary>
              <div style={{ marginTop: 10 }}>
              {[
                { t: "総額で比較する", d: "1回あたりの料金ではなく「目標の白さまでに必要な回数 × 単価 + 初診料など」の総額で比べるのがおすすめです。" },
                { t: "通いやすさ", d: "ホワイトニングは複数回の通院が前提になることが多いもの。駅からの距離・診療時間・予約の取りやすさを確認しましょう。" },
                { t: "施術者と保証", d: "歯科医師・歯科衛生士が施術するか、返金保証やアフターフォローがあるかは安心材料になります。" },
              ].map((p, i) => (
                <div key={p.t} style={{ display: "flex", gap: 10, alignItems: "flex-start", marginTop: i === 0 ? 0 : 10 }}>
                  <div style={{ flexShrink: 0, width: 22, height: 22, borderRadius: 999, background: `linear-gradient(135deg, ${C.gold}, ${C.goldDark})`, color: "#fff", fontSize: 11, fontWeight: 900, display: "flex", alignItems: "center", justifyContent: "center", marginTop: 1 }}>{i + 1}</div>
                  <div>
                    <span style={{ fontSize: 12.5, fontWeight: 900 }}>{p.t}</span>
                    <span style={{ fontSize: 11.5, color: C.sub, lineHeight: 1.7, display: "block" }}>{p.d}</span>
                  </div>
                </div>
              ))}
              </div>
            </details>
            <p style={{ fontSize: 10, color: C.sub, lineHeight: 1.6, marginTop: 16 }}>
              ※当セクションはアフィリエイト広告(A8.net)を利用しています。※料金・キャンペーン等の最新情報は各公式サイトにてご確認ください。※本アプリのシミュレーションは演出であり、実際の施術効果を保証するものではありません。
            </p>
          </div>

          {/* ---------- 方式ガイド ---------- */}
          <section style={{ background: C.champagne, borderTop: `1px solid ${C.line}`, borderBottom: `1px solid ${C.line}`, padding: "30px 0 34px" }}>
            <div className="hm-container">
              <div style={{ display: "flex", alignItems: "baseline", gap: 12, marginBottom: 6, flexWrap: "wrap" }}>
                <h2 className="hm-underline hm-reveal" style={{ fontFamily: SERIF, fontSize: 20, fontWeight: 600, letterSpacing: 1, margin: 0 }}>ホワイトニング3方式のちがい</h2>
                <span style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 2, color: C.goldDark }}>GUIDE</span>
              </div>
              <p style={{ fontSize: 12.5, color: C.sub, lineHeight: 1.8, margin: "0 0 16px" }}>
                場所や費用の見方から、自分に合う方式を比較できます。
              </p>
              <div className="hm-steps">
                {METHOD_GUIDE.map((g, gi) => (
                  <div
                    key={g.id}
                    className="hm-reveal"
                    style={{ background: C.card, borderRadius: 16, border: `1px solid ${C.line}`, padding: "18px 18px 16px", transitionDelay: `${gi * 90}ms` }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10 }}>
                      <img src={g.icon} alt="" aria-hidden="true" style={{ width: 42, height: 42 }} />
                      <div>
                        <div style={{ fontFamily: SERIF, fontSize: 15.5, fontWeight: 600 }}>{g.name}</div>
                        <div style={{ fontSize: 10.5, color: C.goldDark, fontWeight: 700 }}>{g.place}</div>
                      </div>
                    </div>
                    <div style={{ borderTop: `1px dashed ${C.line}`, paddingTop: 10, display: "grid", gap: 5 }}>
                      <div style={{ fontSize: 11.5 }}><span style={{ fontWeight: 900, color: C.goldDark }}>料金の目安</span><span style={{ marginLeft: 8, color: C.ink, fontWeight: 700 }}>{g.price}</span></div>
                      <div style={{ fontSize: 11.5 }}><span style={{ fontWeight: 900, color: C.goldDark }}>こんな人に</span><span style={{ marginLeft: 8, color: C.sub }}>{g.fit}</span></div>
                    </div>
                    <details style={{ marginTop: 10, fontSize: 12, color: C.ink, lineHeight: 1.85 }}>
                      <summary style={{ cursor: "pointer", color: C.goldDark, fontWeight: 700 }}>方式の特徴を見る</summary>
                      <p style={{ margin: "6px 0 0" }}>{g.body}</p>
                    </details>
                    <a
                      href={g.id === "home" ? "/whitening/home-price.html" : "/whitening/price.html#" + g.id}
                      onClick={() => {
                        track(g.id === "home" ? "to_home_price" : "to_price_page", {
                          source_page: "simulator",
                          placement: "method_guide",
                          method: g.id,
                          target_page: g.id === "home" ? "home_price" : "price",
                        });
                      }}
                      style={{ display: "inline-block", marginTop: 10, color: C.goldDark, fontSize: 12.5, fontWeight: 800 }}
                    >料金・条件を見る</a>
                  </div>
                ))}
              </div>
              <div style={{ marginTop: 14 }}>
                <a
                  href="/whitening/price.html"
                  onClick={() => track("to_price_page", { position: "guide" })}
                  style={{ display: "inline-block", fontSize: 12.5, fontWeight: 700, color: C.goldDark, background: C.card, border: `1.5px solid ${C.gold}`, borderRadius: 999, padding: "10px 20px", textDecoration: "none" }}
                >
                  💰 ホワイトニングの費用・料金相場をくわしく見る →
                </a>
              </div>
              <p style={{ fontSize: 10, color: C.sub, lineHeight: 1.6, marginTop: 14, marginBottom: 0 }}>
                ※料金は一般的な目安です。実際の料金・施術内容は各歯科医院・サロンにご確認ください。※効果の感じ方には個人差があります。
              </p>
            </div>
          </section>

          {/* ---------- FAQ ---------- */}
          <div className="hm-container" style={{ paddingTop: 28, paddingBottom: 44 }}>
            <div style={{ display: "flex", alignItems: "baseline", gap: 12, marginBottom: 14, flexWrap: "wrap" }}>
              <h2 className="hm-underline hm-reveal" style={{ fontFamily: SERIF, fontSize: 20, fontWeight: 600, letterSpacing: 1, margin: 0 }}>よくある質問</h2>
              <span style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 2, color: C.goldDark }}>FAQ</span>
            </div>
            <div style={{ display: "grid", gap: 8, maxWidth: 780 }}>
              {FAQS.map((f, fi) => (
                <details key={f.q} className="hm-reveal" style={{ background: C.card, border: `1px solid ${C.line}`, borderRadius: 14, padding: "0 16px", transitionDelay: `${Math.min(fi, 4) * 60}ms` }}>
                  <summary style={{ cursor: "pointer", listStyle: "none", display: "flex", alignItems: "center", gap: 10, padding: "13px 0", fontSize: 13, fontWeight: 700 }}>
                    <span style={{ flexShrink: 0, color: C.gold, fontFamily: SERIF, fontWeight: 700 }}>Q.</span>{f.q}
                  </summary>
                  <p style={{ fontSize: 12.5, color: C.sub, lineHeight: 1.9, margin: 0, padding: "0 0 14px 24px", borderTop: `1px dashed ${C.line}`, paddingTop: 12 }}>{f.a}</p>
                </details>
              ))}
            </div>
            <div style={{ marginTop: 24, textAlign: "center" }}>
              <button
                className="hm-cta"
                onClick={() => goSim("faq_cta")}
                style={{ border: "none", background: `linear-gradient(135deg, ${C.gold}, ${C.goldDark})`, color: "#fff", fontWeight: 900, fontSize: 14, borderRadius: 999, padding: "15px 40px", letterSpacing: 1, boxShadow: "0 8px 24px rgba(192,145,60,0.35)" }}
              >
                ✨ 無料でシミュレーションする →
              </button>
            </div>
          </div>
        </main>
      )}

      {screen === "sim" && (
        <main style={{ maxWidth: 560, margin: "0 auto", padding: "0 16px 40px" }}>
          <button onClick={() => { stopCamera(); setScreen("home"); }} style={{ background: "none", border: "none", color: C.goldDark, fontWeight: 700, fontSize: 13, padding: "16px 0 12px" }}>
            ← ホームに戻る
          </button>

          {/* ---------- 画像エリア ---------- */}
          {!imgSrc && !cameraOn && (
            <div style={{ background: C.card, borderRadius: 20, padding: "36px 24px", textAlign: "center", border: `1px solid ${C.line}` }}>
              <div style={{ fontSize: 40 }}>😁</div>
              <div style={{ fontFamily: SERIF, fontWeight: 600, fontSize: 17, margin: "8px 0 4px" }}>歯が見える笑顔の写真を用意</div>
              <div style={{ fontSize: 12, color: C.sub, marginBottom: 20 }}>明るい場所で、歯がはっきり写っているほど精度が上がります</div>
              <label htmlFor="hm-photo-input" style={{ display: "block", background: `linear-gradient(135deg, ${C.gold}, ${C.goldDark})`, color: "#fff", fontWeight: 900, borderRadius: 14, padding: "14px 0", fontSize: 14, marginBottom: 10, cursor: "pointer" }}>
                📷 写真をアップロード
              </label>
              <input id="hm-photo-input" type="file" accept="image/*" onChange={onFile} style={SR_ONLY} />
              <button onClick={startCamera} style={{ width: "100%", background: C.card, color: C.goldDark, fontWeight: 900, borderRadius: 14, padding: "13px 0", fontSize: 14, border: `2px solid ${C.gold}` }}>
                🤳 インカメラで撮影
              </button>
              <div style={{ marginTop: 14, background: C.champagne, borderRadius: 10, padding: "10px 12px", fontSize: 11, color: C.sub, lineHeight: 1.7, textAlign: "left" }}>
                🔒 写真はお使いの端末内でのみ処理されます。サーバーへの送信・保存は行わず、診断などに使われることもありません。
              </div>
              {camError && <div style={{ fontSize: 12, color: "#B4452F", marginTop: 12 }}>{camError}</div>}
              {imgStatus && <div style={{ fontSize: 12, color: imgStatus === "読み込み中…" ? C.sub : "#B4452F", marginTop: 12, lineHeight: 1.6, textAlign: "left" }}>{imgStatus}</div>}
            </div>
          )}

          {cameraOn && (
            <div style={{ background: "#000", borderRadius: 20, overflow: "hidden", position: "relative" }}>
              <video ref={videoRef} playsInline muted style={{ width: "100%", display: "block", transform: "scaleX(-1)" }} />
              <div style={{ position: "absolute", bottom: 16, left: 0, right: 0, display: "flex", justifyContent: "center", gap: 12 }}>
                <button onClick={capture} style={{ background: "#fff", border: "none", borderRadius: 999, width: 64, height: 64, fontSize: 24 }}>📸</button>
                <button onClick={stopCamera} style={{ background: "rgba(0,0,0,0.5)", color: "#fff", border: "1px solid #fff", borderRadius: 999, padding: "0 16px", fontWeight: 700 }}>閉じる</button>
              </div>
            </div>
          )}

          {imgSrc && (
            <>
              <div
                style={{ position: "relative", borderRadius: 20, overflow: "hidden", touchAction: "none", border: `1px solid ${C.line}` }}
                onMouseDown={onDown} onMouseMove={onMove} onMouseUp={onUp} onMouseLeave={onUp}
                onTouchStart={onDown} onTouchMove={onMove} onTouchEnd={onUp}
              >
                <canvas ref={canvasRef} style={{ width: "100%", display: "block" }} />
                {editMode === "compare" && (
                  <>
                    <div style={{ position: "absolute", top: 10, left: 10, fontSize: 10, fontWeight: 900, background: "rgba(43,36,26,0.55)", color: "#fff", borderRadius: 6, padding: "4px 8px" }}>BEFORE</div>
                    <div style={{ position: "absolute", top: 10, right: 10, fontSize: 10, fontWeight: 900, background: C.gold, color: "#fff", borderRadius: 6, padding: "4px 8px" }}>AFTER</div>
                    <div style={{ position: "absolute", top: 0, bottom: 0, left: `${split * 100}%`, width: 0 }}>
                      <div style={{ position: "absolute", top: mouth.cy < 0.5 ? "76%" : "24%", left: -16, width: 32, height: 32, borderRadius: 999, background: "#fff", boxShadow: "0 2px 8px rgba(0,0,0,0.3)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, transform: "translateY(-50%)" }}>⇔</div>
                    </div>
                  </>
                )}
                {editMode === "area" && (
                  <div style={{ position: "absolute", bottom: 10, left: 10, right: 10, fontSize: 11, fontWeight: 700, background: "rgba(192,145,60,0.92)", color: "#fff", borderRadius: 10, padding: "8px 12px", textAlign: "center" }}>
                    {detecting
                      ? "口元を自動検出しています…(枠はいつでも手動で動かせます)"
                      : (detectMsg || "① 金色の枠をタップ/ドラッグで口元に合わせてください")}
                  </div>
                )}
              </div>
              {editMode === "area" && (
                <div style={{ background: C.card, borderRadius: 16, padding: 16, marginTop: 10, border: `1px solid ${C.line}` }}>
                  <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>枠の大きさ</div>
                  <input
                    type="range" min="0.07" max="0.32" step="0.005"
                    value={mouth.r}
                    onChange={(e) => setMouth((prev) => ({ ...prev, r: Number(e.target.value) }))}
                    style={{ width: "100%", accentColor: C.gold }}
                  />
                  <button
                    onClick={() => {
                      // 確認済みの範囲を基準に比較を開始し、後から検出結果で上書きしない。
                      userMovedRef.current = true;
                      splitRef.current = mouth.cx;
                      setSplit(mouth.cx);
                      setEditMode("compare");
                      track("sim_compare", {
                        ...entryContextRef.current, method, sessions, source_page: "simulator",
                      });
                    }}
                    style={{ width: "100%", marginTop: 10, background: `linear-gradient(135deg, ${C.gold}, ${C.goldDark})`, border: "none", color: "#fff", fontWeight: 900, fontSize: 14, borderRadius: 12, padding: "13px 0" }}
                  >
                    ② この範囲でシミュレーション開始
                  </button>
                </div>
              )}
              {editMode === "compare" && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "space-between", alignItems: "center", marginTop: 8 }}>
                  <label htmlFor="hm-photo-input-2" style={{ fontSize: 16, padding: "12px 0", color: "#795019", fontWeight: 700, cursor: "pointer", textDecoration: "underline" }}>
                    写真を変更
                  </label>
                  <input id="hm-photo-input-2" type="file" accept="image/*" onChange={onFile} style={SR_ONLY} />
                  <button onClick={() => setEditMode("area")} style={{ background: "none", border: `1.5px solid ${C.gold}`, color: "#795019", fontWeight: 700, fontSize: 16, borderRadius: 12, padding: "11px 16px" }}>
                    範囲を調整
                  </button>
                </div>
              )}
              {imgStatus && <div style={{ fontSize: 12, color: "#B4452F", marginTop: 8, lineHeight: 1.6 }}>{imgStatus}</div>}

              {editMode === "compare" && (
                <div className="hm-results" ref={offerCardRef} style={{ marginBottom: 36 }}>
                  <section className="hm-match" aria-labelledby="hm-match-title">
                    <h2 className="hm-match-title" id="hm-match-title">
                      <span>2問でわかる</span>あなたに合うホワイトニング
                    </h2>
                    <h3 className="hm-question" id="hm-area">
                      <span data-done={Boolean(areaPreference)} aria-hidden="true">{areaPreference ? "✓" : "1"}</span>
                      通いやすいエリアは？
                    </h3>
                    <div ref={areaQuestionRef} className="hm-choices" role="group" aria-labelledby="hm-area">
                      {[
                        { key: "ginza", label: "東京・銀座" },
                        { key: "osaka_umeda", label: "大阪・梅田" },
                        { key: "other_or_undecided", label: "その他・未定" },
                      ].map((option) => (
                        <button key={option.key} aria-pressed={areaPreference === option.key}
                          onClick={() => selectAreaPreference(option.key)}>
                          {option.label}
                        </button>
                      ))}
                    </div>
                    {isOsaka ? <>
                      <h3 className="hm-question" id="hm-priority">
                        <span data-done={Boolean(pick)} aria-hidden="true">{pick ? "✓" : "2"}</span>
                        梅田で、どう始めたいですか？
                      </h3>
                      <div className="hm-choices hm-priorities" role="group" aria-labelledby="hm-priority">
                        {UMEDA_CHOICES.map(choice => (
                          <button key={choice.key} aria-pressed={umedaChoice === choice.key}
                            onClick={() => {
                              if (umedaChoice !== choice.key) {
                                notePromptInteraction();
                                track("umeda_choice_selected", { ...umedaParams(choice), placement: "result_umeda_question" });
                              }
                              setUmedaChoice(choice.key);
                              revealRecommendations();
                            }}>
                            {choice.label}
                          </button>
                        ))}
                      </div>
                    </> : <>
                    <h3 className="hm-question" id="hm-timing">
                      <span data-done={Boolean(timing)} aria-hidden="true">{timing ? "✓" : "2"}</span>
                      いつまでに白くしたいですか？
                    </h3>
                    <div className="hm-choices" role="group" aria-labelledby="hm-timing">
                      {[
                        { key: "2w", label: "2週間以内" },
                        { key: "1-3m", label: "1〜3ヶ月" },
                        { key: "undecided", label: "まだ未定" },
                      ].map((t) => (
                        <button key={t.key} aria-pressed={timing === t.key} onClick={() => selectTiming(t.key)}>
                          {t.label}
                        </button>
                      ))}
                    </div>
                    </>}
                  </section>

                  {/* ---------- 結果直下オファー: 主推奨1件 + 代替2件 ---------- */}
                  <h2 ref={resultHeadingRef} tabIndex={-1} className="hm-result-heading" style={{ textAlign: "center", fontSize: "1.375rem", marginBottom: 10, scrollMarginTop: 88 }}>
                    {pick ? <><span style={{color:"var(--link)", fontSize:"1.125rem"}}>{pick.lead}</span><br/>あなたへのおすすめは？</> : isOsaka ? osakaTitle : isHomeGuide ? "自宅で始めるときの費用" : answersComplete && !isGinzaUrgent ? "おすすめのサービス" : primaryHeading}
                  </h2>
                  <div style={{ display: "flex", alignItems: "baseline", justifyContent: "center", flexWrap: "wrap", gap: "2px 14px", marginBottom: 24, color: "var(--text-muted)", fontSize: ".875rem" }}>
                    <span>広告（アフィリエイト広告を含みます）</span>
                    <a href="/editorial-policy.html" onClick={() => trackEditorialPolicyClick("result_offer_disclosure")} style={{ color: "var(--link)", textUnderlineOffset: 3 }}>掲載・比較ポリシー</a>
                  </div>
                  {showGinzaGuide && renderDetailLink(whiteMeisterOffer, guidePlacement, true)}
                  {comparisonOnly ? (
                    <div className={isOsaka ? undefined : "hm-result-card"}>
                      {pick ? (
                        <article className="hm-pick">
                          <img src={"/img/clinic-official/" + pick.image} alt="" />
                          <h3>{pick.title}</h3>
                          <strong>{pick.price}</strong>
                          <p>{pick.reason}</p>
                          {pickedOffer?.href && <a
                            ref={umedaButtonRef}
                            className="hm-result-cta"
                            href={pickedOffer.href}
                            target="_blank"
                            rel="nofollow sponsored noopener"
                            onClick={() => {
                              clearPromptOrigin();
                              trackOfferClick({ ...pickedOffer, reason: pick.lead }, "result_umeda_pick", null, pick);
                            }}
                          >
                            {pick.id === "haku-whitening"
                              ? "公式で無料体験の内容・予約を確認"
                              : "公式で料金・Web予約を確認"}
                          </a>}
                        </article>
                      ) : isOsaka ? <UmedaSummary method={method} /> : (
                        <p style={{ margin: "0 0 12px", lineHeight: 1.7 }}>
                          マウスピースと薬剤の初期費用に加えて、薬剤の追加購入や再診の費用も確認しましょう。
                        </p>
                      )}
                      <a ref={isOsaka ? areaGuideRef : null} href={isHomeGuide ? homeGuideUrl : osakaComparisonUrl}
                        onClick={() => isHomeGuide ? trackHomeGuide("result_primary") : trackOsakaComparison("result_primary")}
                        className={pick ? "hm-result-detail" : "hm-result-cta"}>
                        {isHomeGuide ? homeGuideLabel : osakaCta}
                      </a>
                    </div>
                  ) : <>
                  {!recMatched && (
                    <p style={{ fontSize: 16, color: C.ink, lineHeight: 1.8, margin: "0 0 10px" }}>
                      セルフホワイトニングは歯の表面の着色ケアが中心です。歯そのものの色をより明るくしたい場合は、歯科医院のホワイトニングも選択肢になります。
                    </p>
                  )}
                  {timingNote && !showGinzaGuide && !isGinzaUrgent && (
                    <p style={{ fontSize: 16, color: C.ink, lineHeight: 1.8, margin: "0 0 10px", background: C.champagne, border: `1px solid ${C.goldLight}`, borderRadius: 10, padding: "9px 12px" }}>
                      {timingNote}
                    </p>
                  )}
                  <div ref={primaryCardRef} className="hm-result-card">
                    <div style={{ color: "var(--link)", fontWeight: 700 }}>{recommendedOffer.tag}</div>
                    <h4 style={{ fontSize: "1.25rem", lineHeight: 1.5, margin: "4px 0 6px" }}>{recommendedOffer.name}</h4>
                    <div style={{ color: "var(--text-muted)" }}>{recommendedOffer.area}</div>
                    {recommendedOffer.offerId !== "star-whitening" && (
                      <p style={{ margin: "12px 0 0" }}>{primaryRecommendationText}</p>
                    )}
                    <div style={{ fontSize: "1.25rem", fontWeight: 800, color: "var(--link)", marginTop: 20 }}>
                      {offerPriceForMethod(recommendedOffer, method)}
                    </div>
                    {recommendedOffer.priceNote && <div style={{ marginTop: 4 }}>{recommendedOffer.priceNote}</div>}
                    <a
                      href={recommendedOffer.href}
                      target="_blank"
                      rel="nofollow sponsored noopener"
                      onClick={() => trackOfferClick(recommendedOffer, "result_primary")}
                      className="hm-result-cta"
                      style={{ marginTop: 22 }}
                    >
                      {primaryCta}
                    </a>
                    <div style={{ fontSize: ".875rem", color: "var(--text-muted)", marginTop: 10, textAlign: "center" }}>{recommendedOffer.verifiedAt}確認</div>
                    {renderDetailLink(recommendedOffer, "result_primary", resultOpen && isGinzaUrgent)}
                    <img src={recommendedOffer.pixel} alt="" width="1" height="1" style={{ border: 0, position: "absolute", opacity: 0 }} />
                  </div>

                  <div style={{ marginTop: 36 }}>
                    <h4 className="hm-result-heading">ほかの候補</h4>
                    {alternativeOffers.map((offer, index) => {
                      const placement = `result_alternative_${index + 1}`;
                      return (
                        <div key={offer.offerId} style={{ borderTop: "1px solid #d9cebc", padding: "20px 0 8px" }}>
                          <a
                            href={offer.href}
                            target="_blank"
                            rel="nofollow sponsored noopener"
                            onClick={() => trackOfferClick(offer, placement, index + 1)}
                            style={{ display: "block", position: "relative", color: C.ink, textDecoration: "none" }}
                          >
                            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", justifyContent: "space-between", gap: "4px 12px" }}>
                              <strong style={{ fontSize: "1.125rem" }}>{offer.name}</strong>
                              <span style={{ color: "var(--link)", fontWeight: 700 }}>公式へ ›</span>
                            </div>
                            <div style={{ color: "var(--text-muted)", marginTop: 6 }}>{offer.tag}｜{offer.area}</div>
                            <strong style={{ display: "block", marginTop: 10, color: "var(--link)", fontSize: "1.125rem" }}>{offerPriceForMethod(offer, method)}</strong>
                            <img src={offer.pixel} alt="" width="1" height="1" style={{ border: 0, position: "absolute", opacity: 0 }} />
                          </a>
                          {renderDetailLink(offer, placement)}
                        </div>
                      );
                    })}
                  </div>
                  </>}
                  <div style={{ fontSize: ".875rem", color: "var(--text-muted)", marginTop: 18 }}>
                    ※アフィリエイト広告を利用しています。最新の料金・対象院は公式サイトでご確認ください。
                  </div>
                </div>
              )}

              {editMode === "compare" && method === "self" && WHITE_MEDICAL_CLEAR.href && (
                <section ref={selfCareOfferRef} aria-labelledby="self-care-offer-heading" style={{ marginTop: 22, padding: 16, background: C.card, border: `1px solid ${C.line}`, borderRadius: 16 }}>
                  <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: "4px 10px", fontSize: 14, lineHeight: 1.6, color: C.ink, fontWeight: 700 }}>
                    <span>広告（アフィリエイト広告を含みます）</span>
                    <a href="/editorial-policy.html" onClick={() => trackEditorialPolicyClick("result_self_care")} style={{ color: "#795019", textUnderlineOffset: 2 }}>掲載・比較ポリシー</a>
                  </div>
                  <h3 id="self-care-offer-heading" style={{ fontSize: 18, lineHeight: 1.7, margin: "12px 0 8px" }}>通院せず、毎日の歯みがきで着色汚れをケアしたい方へ</h3>
                  <p style={{ margin: 0, fontSize: 16, fontWeight: 700, lineHeight: 1.7 }}>{WHITE_MEDICAL_CLEAR.name}</p>
                  <p style={{ margin: "6px 0 0", color: "#5e544a", fontSize: 14, lineHeight: 1.7 }}>シミュレーション画像は、この商品の使用結果を示すものではありません。</p>
                  <a href={WHITE_MEDICAL_CLEAR.href} target="_blank" rel="nofollow sponsored noopener" onClick={trackSelfCareOfferClick} style={{ display: "block", marginTop: 14, padding: "13px 12px", borderRadius: 14, background: "#86591e", color: "#fff", fontSize: 16, fontWeight: 700, lineHeight: 1.5, textAlign: "center", textDecoration: "none" }}>単品の価格・送料を公式で確認</a>
                  {import.meta.env.PROD && typeof window !== "undefined" && window.location.hostname === "www.hamulation.com" && (
                    <img src={WHITE_MEDICAL_CLEAR.pixel} alt="" width="1" height="1" style={{ border: 0, position: "absolute", opacity: 0 }} />
                  )}
                </section>
              )}

              {/* ---------- 仕上がり別プリセット ---------- */}
              <div style={{ marginTop: 32 }}>
                <div style={{ fontSize: 18, fontWeight: 700, marginBottom: 8 }}>仕上がりの目安から選ぶ</div>
                <div style={{ display: "flex", gap: 8 }}>
                  {[
                    { idx: 4, key: "natural", label: "自然な白さ", desc: "A1相当" },
                    { idx: 6, key: "bright", label: "しっかり白さ", desc: "B1相当" },
                  ].map((g) => (
                    <button
                      key={g.key}
                      onClick={() => applyGoal(g.idx, g.key)}
                      style={{
                        flex: 1, display: "flex", alignItems: "center", gap: 8, borderRadius: 14, padding: "10px 12px",
                        border: shadeIdx === g.idx ? `2px solid ${C.gold}` : `1.5px solid ${C.line}`,
                        background: shadeIdx === g.idx ? C.champagne : C.card, textAlign: "left",
                      }}
                    >
                      <span style={{ width: 22, height: 22, borderRadius: 6, background: SHADES[g.idx].hex, border: `1px solid ${C.line}`, flexShrink: 0 }} />
                      <span>
                        <span style={{ display: "block", fontWeight: 900, fontSize: 16 }}>{g.label}</span>
                        <span style={{ display: "block", fontSize: 14, color: "#5e544a" }}>{g.desc}</span>
                      </span>
                    </button>
                  ))}
                </div>
                <div style={{ fontSize: 14, color: "#5e544a", marginTop: 6 }}>選ぶとプレビューの方式と回数が変わります。</div>
              </div>

              {editMode === "compare" && (
                <section aria-labelledby="result-method-price-heading" style={{ marginTop: 36, padding: "24px 18px", borderRadius: 18, background: C.card }}>
                  <h3 id="result-method-price-heading" style={{ margin: 0, fontSize: 20, lineHeight: 1.5 }}>3つの方法と料金を比べる</h3>
                  <p style={{ margin: "5px 0 12px", fontSize: 14, fontWeight: 700, color: "#5e544a" }}>掲載サービスの料金例</p>
                  <div style={{ display: "grid", gap: 10 }}>
                    {RESULT_METHOD_PRICE_EXAMPLES.map((example) => (
                      <div key={example.method} style={{ minWidth: 0, borderTop: `1px solid ${C.line}`, padding: "16px 0" }}>
                        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: "4px 10px" }}>
                          <span style={{ fontSize: 16, fontWeight: 700, color: C.ink }}>{example.label}</span>
                          <strong style={{ fontSize: 18, lineHeight: 1.5, color: "#795019" }}>{example.price}</strong>
                        </div>
                        <p style={{ margin: "5px 0 8px", fontSize: 14, lineHeight: 1.6, color: "#5e544a" }}>{example.detail}</p>
                        <a href={example.href} onClick={() => track("to_price_page", { source_page: "simulator", placement: "result_method_price_compare", method: example.method, target_page: example.targetPage })} style={{ display: "inline-block", fontSize: 16, lineHeight: 1.6, fontWeight: 900, color: "#795019", textUnderlineOffset: 3 }}>{example.linkLabel} →</a>
                      </div>
                    ))}
                  </div>
                  <p style={{ margin: "12px 0 0", fontSize: 14, lineHeight: 1.7, color: "#5e544a" }}>写真は仕上がりのイメージです。料金例は、この白さに必要な回数や総額を示すものではありません。</p>
                </section>
              )}

              {/* ---------- 方式 ---------- */}
              <div style={{ marginTop: 16 }}>
                <div style={{ fontSize: 18, fontWeight: 700, marginBottom: 8 }}>ホワイトニングの方式</div>
                <div style={{ display: "flex", gap: 8 }}>
                  {METHODS.map((mm) => (
                    <button key={mm.id} onClick={() => selectResultMethod(mm.id)}
                      style={{
                        flex: 1, borderRadius: 14, padding: "12px 4px 10px",
                        border: method === mm.id ? `2px solid ${C.gold}` : `1.5px solid ${C.line}`,
                        background: method === mm.id ? C.champagne : C.card,
                      }}>
                      {METHOD_ICONS[mm.id] && (
                        <img src={METHOD_ICONS[mm.id]} alt="" aria-hidden="true" style={{ width: 40, height: 40, display: "block", margin: "0 auto 6px", opacity: method === mm.id ? 1 : 0.75 }} />
                      )}
                      <div style={{ fontWeight: 700, fontSize: 16, color: method === mm.id ? "#795019" : C.ink }}>{mm.label}</div>
                      <div style={{ fontSize: 14, color: "#5e544a", marginTop: 2 }}>{mm.desc}</div>
                    </button>
                  ))}
                </div>
              </div>

              {/* ---------- 回数 ---------- */}
              <div style={{ marginTop: 16, background: C.card, borderRadius: 16, padding: 16, border: `1px solid ${C.line}` }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <div style={{ fontSize: 18, fontWeight: 700 }}>施術回数</div>
                  <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
                    <button onClick={() => changeResultSessions(Math.max(1, sessions - 1))} style={{ width: 44, height: 44, borderRadius: 999, border: `1.5px solid ${C.line}`, background: C.card, fontSize: 18, fontWeight: 700 }}>−</button>
                    <span style={{ fontSize: 20, fontWeight: 900, minWidth: 44, textAlign: "center" }}>{sessions}回</span>
                    <button onClick={() => changeResultSessions(Math.min(6, sessions + 1))} style={{ width: 44, height: 44, borderRadius: 999, border: "none", background: "#86591e", color: "#fff", fontSize: 18, fontWeight: 700 }}>＋</button>
                  </div>
                </div>
                <div style={{ fontSize: 14, color: "#5e544a", marginTop: 8, lineHeight: 1.6 }}>※{m.unit}</div>

                {/* ---------- 開始シェード(今の歯の色) ---------- */}
                <div style={{ marginTop: 16 }}>
                  <div style={{ fontSize: 16, color: "#5e544a", marginBottom: 6 }}>今の歯に近い色を選ぶ</div>
                  <div style={{ display: "flex", gap: 8 }}>
                    {[
                      { idx: 1, label: "A3.5", desc: "やや濃いめ" },
                      { idx: 2, label: "A3", desc: "平均的" },
                      { idx: 3, label: "A2", desc: "明るめ" },
                    ].map((o) => (
                      <button
                        key={o.idx}
                        onClick={() => selectResultStartShade(o.idx)}
                        style={{
                          flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 6,
                          borderRadius: 12, padding: "9px 4px",
                          border: startShade === o.idx ? `2px solid ${C.gold}` : `1.5px solid ${C.line}`,
                          background: startShade === o.idx ? C.champagne : C.card,
                        }}
                      >
                        <span style={{ width: 16, height: 16, borderRadius: 4, background: SHADES[o.idx].hex, border: `1px solid ${C.line}`, flexShrink: 0 }} />
                        <span style={{ textAlign: "center" }}>
                          <span style={{ display: "block", fontWeight: 900, fontSize: 16, lineHeight: 1.2, color: startShade === o.idx ? "#795019" : C.ink }}>{o.label}</span>
                          <span style={{ display: "block", fontSize: 14, color: "#5e544a" }}>{o.desc}</span>
                        </span>
                      </button>
                    ))}
                  </div>
                </div>

                {/* ---------- シェードガイド ---------- */}
                <div style={{ marginTop: 16 }}>
                  <div style={{ fontSize: 16, color: "#5e544a", marginBottom: 6 }}>白さの目安</div>
                  <div style={{ display: "flex", gap: 3 }}>
                    {SHADES.map((s, i) => (
                      <div key={s.name} style={{ flex: 1, textAlign: "center" }}>
                        <div style={{
                          height: 34, borderRadius: 6, background: s.hex,
                          border: i === shadeIdx ? `3px solid ${C.gold}` : "3px solid transparent",
                          boxSizing: "border-box",
                        }} />
                        <div style={{ fontSize: 14, marginTop: 3, fontWeight: i === shadeIdx ? 900 : 400, color: i === shadeIdx ? "#795019" : "#5e544a" }}>{s.name}</div>
                      </div>
                    ))}
                  </div>
                  <div style={{ fontSize: 16, marginTop: 8, fontWeight: 700, color: "#795019" }}>
                    {m.label}ホワイトニング {sessions}回で「{SHADES[shadeIdx].name}」相当の白さイメージ
                  </div>
                  {atSelfCeiling && (
                    <div style={{ marginTop: 10, background: C.champagne, border: `1px solid ${C.goldLight}`, borderRadius: 12, padding: "12px 14px" }}>
                      <p style={{ fontSize: 16, color: C.ink, lineHeight: 1.8, margin: 0 }}>
                        セルフは表面の着色ケアが中心です。本来の歯の色より明るくしたい場合は、歯科医院でご相談ください。
                      </p>
                      <button
                        onClick={() => { selectResultMethod("office"); track("sim_switch_office_from_self"); }}
                        style={{ marginTop: 10, border: `1.5px solid ${C.gold}`, background: C.card, color: "#795019", fontWeight: 900, fontSize: 16, borderRadius: 999, padding: "9px 18px" }}
                      >
                        オフィスの目安に切り替えてみる →
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {editMode === "compare" && (
                <details className="hm-results hm-photo-tools">
                  <summary>比較画像の保存・シェア</summary>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
                    <button type="button" onClick={saveResultImage}>画像を保存</button>
                    <button type="button" onClick={shareResultImage}>シェアする</button>
                  </div>
                  <p style={{ fontSize: ".875rem", color: "var(--text-muted)", marginTop: 10 }}>
                    画像には効果を保証しない旨の注記とロゴ・URLが入ります。
                  </p>
                </details>
              )}

              {/* ---------- 代替導線: ほかの方式・お店を一覧で比較(オファーカードが本命) ---------- */}
              <button
                onClick={() => {
                  suppressClinicPrompt("continue_simulation", { trackDismiss: true });
                  setSimIntent({ method: m.id, methodLabel: m.label, shade: SHADES[shadeIdx].name });
                  setScreen("home");
                  track("sim_to_clinics", { method: m.id, sessions, shade: SHADES[shadeIdx].name });
                  requestAnimationFrame(() => document.getElementById("hm-clinics")?.scrollIntoView({ behavior: "smooth" }));
                }}
                style={{ width: "100%", marginTop: 18, background: C.card, border: `1.5px solid ${C.gold}`, color: "#795019", fontWeight: 900, fontSize: 14, borderRadius: 16, padding: "14px 0" }}>
                ほかの方式・お店も一覧で比較する →
              </button>

              <p style={{ fontSize: 14, color: "#5e544a", lineHeight: 1.6, marginTop: 14 }}>
                写真はイメージで、効果や白さを保証しません。効果には個人差があります。詳しくは歯科医院へご相談ください。<br />写真は端末内で処理し、サーバーに送信・保存しません。
              </p>
              {editMode === "compare" && clinicPromptVisible && clinicPromptInline && renderClinicPrompt(true)}
            </>
          )}
        </main>
      )}

      {/* ---------- Phase1: スマホ下部固定CTA(オファーカードが画面外のときのみ) ---------- */}
      {showSticky && (
        <div style={{ position: "fixed", left: 0, right: 0, bottom: 0, zIndex: 50, background: "rgba(255,255,255,0.96)", backdropFilter: "blur(6px)", borderTop: `1px solid ${C.line}`, boxShadow: "0 -4px 16px rgba(0,0,0,0.08)", padding: "10px 16px calc(10px + env(safe-area-inset-bottom))" }}>
          <a
            href={isOsaka ? osakaComparisonUrl : isHomeGuide ? homeGuideUrl : recommendedOffer.href}
            target={comparisonOnly ? undefined : "_blank"}
            rel={comparisonOnly ? undefined : "nofollow sponsored noopener"}
            onClick={() => isOsaka ? trackOsakaComparison("result_sticky") : isHomeGuide ? trackHomeGuide("result_sticky") : trackOfferClick(recommendedOffer, "result_sticky")}
            className="hm-result-cta"
            style={{ maxWidth: 560, margin: "0 auto" }}
          >
            {isOsaka ? "梅田3社の初回費用を比較 →" : isHomeGuide ? homeGuideLabel : primaryStickyCta}
          </a>
        </div>
      )}

      {screen === "sim" && !clinicPromptInline && renderClinicPrompt(false)}

      {/* ---------- フッター ---------- */}
      <footer style={{ borderTop: `1px solid ${C.line}`, background: C.champagne }}>
        <ShadeStrip height={5} radius={0} />
        <div style={{ padding: "26px 20px 40px", textAlign: "center" }}>
          <div style={{ fontSize: 11, color: C.sub, display: "flex", justifyContent: "center", gap: 16, flexWrap: "wrap" }}>
            <a href="/whitening/price.html" style={{ color: C.goldDark, fontWeight: 700 }}>費用・料金相場</a>
            <a href="https://column.hamulation.com/" style={{ color: C.goldDark, fontWeight: 700 }}>コラム</a>
            <a href="/privacy.html" style={{ color: C.sub }}>プライバシーポリシー</a>
            <a href="/terms.html" style={{ color: C.sub }}>免責事項</a>
            <a href="/editorial-policy.html" onClick={() => trackEditorialPolicyClick("footer")} style={{ color: C.sub }}>掲載・比較ポリシー</a>
            <a href="/about.html" style={{ color: C.sub }}>運営者情報</a>
          </div>
          <div style={{ fontSize: 10, color: C.sub, marginTop: 10 }}>© 2026 ハミュレーション</div>
        </div>
      </footer>
      {resultOpen && <div aria-hidden style={{ height: `calc(${showPrompt && !clinicPromptInline ? "65dvh" : "8rem"} + env(safe-area-inset-bottom))` }} />}
    </div>
  );
}

