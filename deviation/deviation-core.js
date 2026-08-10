/* ============================================================================
   deviation-core.js  —  偏差機関コア v1.1
   無限音楽機関シリーズ共通の「予測と偏差」制御器
   ----------------------------------------------------------------------------
   音響ライブラリに依存しない。Tone.js / WebAudio / MIDI / OSC のいずれの
   生成器にも接続できる。ホストは素材の保持と発音を担当し、本モジュールは
   「いつ・どれだけ変えるか」だけを決める。

   v1.1 の変更(v1.0 とAPI互換。詳細は CHANGELOG.md):
     - 齢の判定を予測器に合わせた。v1.0 は常に直前のサイクルと比べていたため、
       ラグ1で戻ってこない様式(recurrence/grammar)では慣れが永久に0になった
     - 可変長サイクル向けの距離関数を追加(既存の binary/pitchSeq は長さ不一致で1を返す)
     - saturated の判定サイクル数をパラメータ化。1サイクルが数十秒の様式では
       固定値32だと警告が出るまで15分以上かかる
     - force() のログに上限がなかったのを step() と揃えた
   ============================================================================ */

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const chance = (p) => Math.random() < p;

/* ---------------------------------------------------------------------------
   既定パラメータ
   --------------------------------------------------------------------------- */
export const DEFAULT_PARAMS = {
  tau: 5,              // 慣れの時定数（サイクル数）。大きいほど飽和が遅い
  famThreshold: 0.40,  // この慣れを超えてから偏差を検討し始める
  famGain: 1.7,        // 慣れ→偏差確率の傾き
  famHigh: 0.92,       // これを超えたら追加の偏差を検討する
  famHighProb: 0.55,
  changeRate: 0.55,    // 様式ごとの基礎変化率
  appetite: 1.0,       // 実行時の変化欲求（UIから可変）
  targetSurprise: 0.12,// 最適予測誤差（様式ごとに較正する）
  sigma: 0.075,        // Wundt曲線の幅
  lambda: 0.55,        // 予測誤差の平滑化係数
  freezeFactor: 2.6,   // 目標のこの倍を超えたら反復固定に入る
  freezeMin: 3,
  freezeMax: 7,
  maxPerCycle: 2,      // 1サイクルあたりの偏差適用上限
  ki: 0.30,            // 積分ゲイン。測定誤差を目標へ引き戻す強さ
  driveMin: 0.15,
  driveMax: 6.0,
  satCycles: 32,       // driveが上限に張り付いたまま何サイクル続いたら能力不足とみなすか。
                       // 1サイクルが長い様式では小さくする(1小節=2秒なら32でよいが、
                       // 1セクション=30秒の様式では32サイクルは15分以上に相当する)
};

/* ---------------------------------------------------------------------------
   距離関数の部品
   素材の型ごとに用意する。いずれも [0,1] を返すこと。
   --------------------------------------------------------------------------- */
export const Distance = {
  // 二値リズム列（[0,1,0,1,...]）
  binary(a, b) {
    if (!a || !b || a.length !== b.length) return 1;
    let d = 0;
    for (let i = 0; i < a.length; i++) if (!!a[i] !== !!b[i]) d++;
    return d / a.length;
  },

  // 音高列。null は休符。オクターブ違いは半分の距離として数える
  pitchSeq(a, b) {
    if (!a || !b || a.length !== b.length) return 1;
    let d = 0;
    for (let i = 0; i < a.length; i++) {
      const x = a[i], y = b[i];
      if (x == null && y == null) continue;
      if (x == null || y == null) { d += 1; continue; }
      const px = typeof x === "object" ? x.n : x;
      const py = typeof y === "object" ? y.n : y;
      if (px === py) continue;
      d += (px - py) % 12 === 0 ? 0.5 : 1;
    }
    return d / a.length;
  },

  // 和音（音高集合）。共通音の割合で測る
  chord(a, b) {
    if (!a || !b || !a.length || !b.length) return 1;
    const sa = new Set(a), sb = new Set(b);
    let common = 0;
    sa.forEach((n) => { if (sb.has(n)) common++; });
    return 1 - common / Math.max(sa.size, sb.size);
  },

  // 連続パラメータ。range は想定される全振幅
  scalar(range) {
    return (a, b) => clamp(Math.abs(a - b) / range, 0, 1);
  },

  // 記号列。長さが違っても飽和しない正規化ハミング距離。
  // 和音記号や技法ラベルのように、サイクルごとに長さが変わりうる素材向け。
  // binary/pitchSeq は長さ不一致で 1 を返すので、可変長の様式には使えない。
  symbols(a, b) {
    if (!a || !b) return 1;
    const L = Math.max(a.length, b.length);
    if (!L) return 0;
    let d = 0;
    for (let i = 0; i < L; i++) if (a[i] !== b[i]) d++;
    return d / L;
  },

  // 既存の距離関数を可変長に耐えるようにする。短いほうに合わせて比較し、
  // 余った分は不一致として数える。
  lenient(fn) {
    return (a, b) => {
      if (!a || !b) return 1;
      const n = Math.min(a.length, b.length), L = Math.max(a.length, b.length);
      if (!L) return 0;
      if (!n) return 1;
      const core = fn(a.slice(0, n), b.slice(0, n));
      return (core * n + (L - n)) / L;
    };
  },

  // 任意構造。JSON 比較のフォールバック
  strict(a, b) {
    return JSON.stringify(a) === JSON.stringify(b) ? 0 : 1;
  },
};

/* ---------------------------------------------------------------------------
   予測器
   ホストの様式に合わせて差し替える。history[0] が直前のサイクル。
   --------------------------------------------------------------------------- */
export const Predictor = {
  // ループ系（テクノ、ミニマル、ブギ）: 前サイクルがそのまま期待値
  loop: (history) => history[0],

  // 通作系（Satie、Bach、バラード）: 直近 n サイクルの多数決を期待値とする。
  // 「戻ってくるはず」という予測を表現できる。
  recurrence: (n = 4) => (history) => {
    const pool = history.slice(0, n).filter(Boolean);
    if (!pool.length) return null;
    const counts = new Map();
    pool.forEach((h) => {
      const k = JSON.stringify(h);
      counts.set(k, (counts.get(k) || 0) + 1);
    });
    let best = null, bestN = -1;
    counts.forEach((v, k) => { if (v > bestN) { bestN = v; best = k; } });
    return best == null ? pool[0] : JSON.parse(best);
  },

  // 文法系（機能和声など）: ホストが与える文法関数に委ねる
  grammar: (fn) => (history, trackId, ctx) => fn(history, trackId, ctx),
};

/* ---------------------------------------------------------------------------
   偏差機関本体
   --------------------------------------------------------------------------- */
export function createDeviationEngine(config) {
  const {
    tracks,                        // string[]
    getSnapshot,                   // () => { [trackId]: material }
    getActive = () => null,        // () => { [trackId]: boolean } | null
    distance,                      // (trackId, a, b) => [0,1]
    salience = {},                 // { [trackId]: number } 知覚上の重み。既定1
    predictor = Predictor.loop,    // (history, trackId, ctx) => expected
    operators = [],                // Operator[]
    historyLength = 8,
    params: userParams = {},
    onLog = null,                  // (entry) => void
  } = config;

  const P = { ...DEFAULT_PARAMS, ...userParams };

  const state = {
    cycle: 0,
    familiarity: 0,
    surprise: 0,
    interest: 0,
    freeze: 0,
    devCount: 0,
    drive: 1,                      // 積分項。実測誤差から自動調整される変化率倍率
    satCount: 0,                   // driveが上限に張り付いた連続サイクル数
    saturated: false,              // オペレータ集合の能力不足を示す警告
    ages: {},
    history: {},                   // trackId -> [newest, ..., oldest]
    lastOps: [],
    log: [],
  };
  tracks.forEach((t) => { state.ages[t] = 0; state.history[t] = []; });

  const weightOf = (t) => (salience[t] === undefined ? 1 : salience[t]);

  function pickOperator(ctx) {
    const usable = operators
      .map((o) => ({ o, w: typeof o.weight === "function" ? o.weight(ctx, state) : (o.weight ?? 1) }))
      .filter((x) => x.w > 0);
    const total = usable.reduce((s, x) => s + x.w, 0);
    if (total <= 0) return null;
    let r = Math.random() * total;
    for (const x of usable) {
      r -= x.w;
      if (r <= 0) return x.o;
    }
    return usable[usable.length - 1].o;
  }

  /* 1サイクル分の制御。ホストは小節境界などで呼ぶ。 */
  function step(ctx = {}) {
    const active = getActive() || null;
    const live = tracks.filter((t) => (active ? active[t] : true));

    // --- 1. 慣れ ---
    // トラックごとに飽和させてから重み付き平均を取る。
    // 齢の平均を先に取ると、一度も変化しないトラックが1本あるだけで
    // その齢が無限に伸び、制御器全体が飽和して動かなくなる。
    let fNum = 0, fDen = 0;
    live.forEach((t) => {
      const w = weightOf(t);
      fNum += (1 - Math.exp(-state.ages[t] / P.tau)) * w;
      fDen += w;
    });
    state.familiarity = fDen > 0 ? fNum / fDen : 0;

    // --- 2. 偏差の決定 ---
    const applied = [];
    if (state.freeze > 0) {
      state.freeze--;
    } else {
      const appetite = ctx.appetite === undefined ? P.appetite : ctx.appetite;
      const rate = ctx.changeRate === undefined ? P.changeRate : ctx.changeRate;
      // 積分項は確率だけでなく発火閾値にも効かせる。
      // 「変化させると慣れが下がり、慣れが下がると変化させられない」という
      // 負帰還が働くため、確率だけを上げても到達できる誤差に上限が生じる。
      const thr = P.famThreshold * clamp(1 / Math.max(state.drive, 0.001), 0.10, 2.5);
      let p = clamp((state.familiarity - thr) * P.famGain, 0, 1) * rate * appetite;
      if (ctx.rateScale) p *= ctx.rateScale;
      p *= clamp(state.drive, 0.15, 2.5);   // 閉ループ補正
      // p は確率ではなく「1サイクルあたりの偏差の期待数」の正規化値として扱う。
      // 単なるベルヌーイ試行だと、どれだけ駆動しても1サイクル1回を超えられない。
      const rateN = clamp(p, 0, 1) * P.maxPerCycle;
      let n = Math.floor(rateN);
      if (chance(rateN - n)) n++;
      if (state.familiarity > P.famHigh && chance(P.famHighProb * appetite)) n++;
      n = Math.min(n, P.maxPerCycle);

      for (let i = 0; i < n; i++) {
        const op = pickOperator(ctx);
        if (!op) break;
        let res = null;
        try { res = op.apply(ctx, state); } catch (_) { res = null; }
        if (!res) continue;
        const entry = {
          cycle: state.cycle,
          op: op.name,
          text: typeof res === "string" ? res : res.text || op.name,
        };
        state.devCount++;
        applied.push(entry);
        state.log.unshift(entry);
        if (state.log.length > 64) state.log.pop();
        if (onLog) onLog(entry);
      }
    }
    state.lastOps = applied;

    // --- 3. 予測誤差 ---
    const after = getSnapshot();
    const expectedOf = {};
    tracks.forEach((t) => { expectedOf[t] = predictor(state.history[t], t, ctx); });
    let num = 0, den = 0;
    live.forEach((t) => {
      const expected = expectedOf[t];
      if (expected === undefined || expected === null) return;
      const d = distance(t, after[t], expected);
      const w = weightOf(t);
      num += d * w;
      den += w;
    });
    const raw = den > 0 ? num / den : 0;
    state.surprise = state.surprise * P.lambda + raw * (1 - P.lambda);

    // --- 4. 興味（Wundt曲線）---
    const target = ctx.targetSurprise === undefined ? P.targetSurprise : ctx.targetSurprise;
    state.interest =
      Math.exp(-Math.pow(state.surprise - target, 2) / (2 * P.sigma * P.sigma)) *
      (0.35 + 0.65 * state.familiarity);

    // --- 5. 閉ループ補正 ---
    // 開ループのままだと、素材や偏差オペレータの粒度によって到達する誤差量が
    // 変わってしまい、移植のたびに変化率を手で調整することになる。
    // 目標との差を積分して変化率そのものを自動調整する。
    const err = (target - state.surprise) / Math.max(target, 0.01);
    state.drive = clamp(state.drive + P.ki * err * 0.1, P.driveMin, P.driveMax);

    // オペレータ集合が目標に届かないことの検出。
    // driveが上限に張り付き続けるのは、変化率の問題ではなく
    // 「用意した偏差が小さすぎる」ことを意味する。より大きな偏差を
    // 追加するか、maxPerCycle を上げる必要がある。
    if (state.drive >= P.driveMax * 0.99 && state.surprise < target * 0.7) state.satCount++;
    else state.satCount = 0;
    state.saturated = state.satCount > P.satCycles;

    // --- 6. 過剰な誤差の後は反復へ戻す ---
    if (raw > target * P.freezeFactor) {
      state.freeze = P.freezeMin + ((Math.random() * (P.freezeMax - P.freezeMin + 1)) | 0);
    }

    // --- 7. 齢と履歴の更新 ---
    // 齢は「予測どおりだった連続回数」。予測器が返す期待値と比べること。
    // v1.0 は常に直前のサイクルと比べていたため、ラグ1で戻ってこない様式
    // (二部形式を recurrence で予測する場合など)は、厳密に反復していても
    // 毎回「変化した」と判定され、慣れが永久に0のまま制御器が動かなかった。
    tracks.forEach((t) => {
      const expected = expectedOf[t] === undefined ? state.history[t][0] : expectedOf[t];
      const changed = expected === undefined || expected === null ? true : distance(t, after[t], expected) > 0;
      state.ages[t] = changed ? 0 : state.ages[t] + 1;
      state.history[t].unshift(clone(after[t]));
      if (state.history[t].length > historyLength) state.history[t].pop();
    });

    state.cycle++;

    return {
      cycle: state.cycle,
      familiarity: state.familiarity,
      surprise: state.surprise,
      rawSurprise: raw,
      interest: state.interest,
      freeze: state.freeze,
      drive: state.drive,
      saturated: state.saturated,
      deviations: applied,
      ages: { ...state.ages },
      devCount: state.devCount,
    };
  }

  /* 外部から強制的に偏差を起こす（UIのボタンなど） */
  function force(opName, ctx = {}) {
    const op = operators.find((o) => o.name === opName);
    if (!op) return null;
    const res = op.apply(ctx, state);
    if (!res) return null;
    const entry = { cycle: state.cycle, op: op.name, text: typeof res === "string" ? res : res.text };
    state.devCount++;
    state.log.unshift(entry);
    if (state.log.length > 64) state.log.pop();
    if (onLog) onLog(entry);
    return entry;
  }

  function reset() {
    state.cycle = 0; state.familiarity = 0; state.surprise = 0;
    state.interest = 0; state.freeze = 0; state.devCount = 0;
    state.drive = 1; state.satCount = 0; state.saturated = false;
    state.log = []; state.lastOps = [];
    tracks.forEach((t) => { state.ages[t] = 0; state.history[t] = []; });
  }

  return { step, force, reset, state, params: P };
}

function clone(v) {
  if (v == null || typeof v !== "object") return v;
  return JSON.parse(JSON.stringify(v));
}

/* ---------------------------------------------------------------------------
   較正ユーティリティ
   参照素材（またはホスト自身の出力）から目標予測誤差を推定する。
   連続するサイクル間の距離の平均を目標値とし、標準偏差から幅を決める。
   (v1.0 のこのコメントは「中央値と四分位範囲」と書いていたが、実装は当初から
    平均と標準偏差であり、下の但し書きのとおり中央値を使ってはいけない)
   --------------------------------------------------------------------------- */
export function calibrate(cycles, distanceFn) {
  const ds = [];
  for (let i = 1; i < cycles.length; i++) ds.push(distanceFn(cycles[i], cycles[i - 1]));
  if (!ds.length) return null;
  // 中央値は使わない。大半のサイクルが無変化な様式では0になってしまい、
  // 「決して変化させない」という誤った目標を与えることになる。
  // 変化の頻度と大きさの両方を織り込む平均を目標値とする。
  const mean = ds.reduce((a, b) => a + b, 0) / ds.length;
  const varr = ds.reduce((a, b) => a + (b - mean) * (b - mean), 0) / ds.length;
  const sorted = [...ds].sort((a, b) => a - b);
  return {
    targetSurprise: mean,
    sigma: Math.max(0.02, Math.sqrt(varr)),
    changeRatio: ds.filter((d) => d > 0).length / ds.length,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    n: ds.length,
  };
}
