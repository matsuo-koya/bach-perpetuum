/* ============================================================================
   deviation-host.js  —  偏差機関の接続補助 v1.0
   無限バッハ機関への移植で必要になった、様式非依存の部品。
   ----------------------------------------------------------------------------
   deviation-core.js が「いつ・どれだけ変えるか」を決めるのに対し、こちらは
   「何を、どう測るか」を組み立てる側を助ける。音響ライブラリにも
   deviation-core 本体にも依存しない。
   ============================================================================ */

/* ---------------------------------------------------------------------------
   構造の写し取り

   移植でいちばん間違えやすいのがここ。生成器が表層(音符の細部)を毎回
   乱数で決める様式では、音符の高さで距離を測ると乱数が予測誤差の大半を占め、
   制御器は「もう十分変化している」と判断して一度も発火しない。実際に固着
   しているのは構造のほうなのに、である。

   無限バッハ機関での実測:
     音符の高さで測った連続サイクル間の距離   0.42 〜 0.70
     構造(和声の筋+音型の種類)で測った距離    0.00 〜 0.03
     目標                                     0.09
   同じ素材から、目標を7倍超えている値と、目標の1/3の値が同時に出る。
   --------------------------------------------------------------------------- */

/* ラベルから通し番号を落とす。「変奏3 (1/4)」のような連番が入っていると、
   実質同じ構造でも毎サイクル別物と判定されてしまう */
export const stripSerial = (s) => String(s).replace(/[0-9０-９]+/g, "#");

/* 移調不変にする。調が動く様式では、生の音高で比べると調が変わっただけで
   距離が出る。無限バッハ機関のトッカータは毎周5度上がるため、生0.66に対し
   主音基準に畳むと0.42まで下がった。差の0.24は転調そのものの見かけの誤差 */
export const relativeToTonic = (midi, tonic) => (midi == null ? null : midi - tonic);
export const pcRelativeToTonic = (midi, tonic) =>
  midi == null ? null : (((midi - tonic) % 12) + 12) % 12;

/* 輪郭を上行/下行/保続の記号にする。半音数のまま持つと表層の揺れを拾う。
   ただし後述のとおり、そもそも輪郭をトラックに入れるべきかは要検討 */
export const dirSymbol = (a, b) => (a == null || b == null ? "." : b > a ? "u" : b < a ? "d" : "-");

/* ---------------------------------------------------------------------------
   サイクル単位の選び方

   deviation-core は「サイクルnの素材」と「予測器が返す期待値」を比べる。
   齢(=何サイクル予測どおりだったか)は v1.1 で予測器に追従するようになったが、
   それでも反復の単位がラグ1に来るようサイクルを取るのがいちばん素直で、
   ホスト側の予測器も単純に済む。

   二部形式(AABB)なら、1段ではなく一巡をひとつのサイクルとして束ねる。
   無限バッハ機関のブーレでは、1段=1サイクルにすると隣接サイクルがA段とB段の
   比較になり、設計どおりの交替が「予測誤差」として計上されてしまった。
   --------------------------------------------------------------------------- */
/* 複数回の生成をひとつのサイクルにまとめる。merge は素材の型ごとに用意する */
export function bundle(generateOnce, times, merge) {
  return () => {
    let acc = null;
    for (let i = 0; i < times; i++) {
      const one = generateOnce(i);
      if (one == null) break;
      acc = acc == null ? one : merge(acc, one);
    }
    return acc;
  };
}
/* 配列を持つスナップショット向けの既定の合流 */
export const mergeArrays = (a, b) => {
  const out = {};
  Object.keys(a).forEach((k) => (out[k] = Array.isArray(a[k]) ? a[k].concat(b[k] || []) : b[k] ?? a[k]));
  return out;
};

/* ---------------------------------------------------------------------------
   トラックの選び方

   制御器が測る誤差は、オペレータが動かせる量でなければならない。
   動かせない量をトラックに入れると、その分だけ誤差枠が埋まり、
   実際に固着している層に手が入らないまま「誤差は足りている」と判断される。
   制御工学でいえば、操作端のない外乱を測っているのと同じ。

   無限バッハ機関での実測(ブーレ・200ステップ):
     輪郭を4分音符ごとに含める   偏差 3回 / 和声の齢 166
     輪郭を小節ごとに粗くする     偏差 1回 (標本が減って分散が増えた)
     輪郭を外す                   偏差 87回 / 和声の齢 0

   オペレータが触る素材が、そのままトラックであるべき。
   --------------------------------------------------------------------------- */
/* オペレータ集合が実際に動かせるトラックだけを残す。
   ops は {name, touches:[trackId...]} の配列 */
export function actionableTracks(tracks, ops) {
  const touched = new Set();
  ops.forEach((o) => (o.touches || []).forEach((t) => touched.add(t)));
  return {
    live: tracks.filter((t) => touched.has(t)),
    inert: tracks.filter((t) => !touched.has(t)),
  };
}

/* ---------------------------------------------------------------------------
   較正の読み方

   calibrate() は目標値を返すが、そのまま使う前に changeRatio を見ること。
   仕様書§2の目安に加え、この移植で分かったのは、
   「変化率が1.00なのに構造が固着している」ことがあるという点。
   表層が毎回変わる様式では changeRatio は当てにならない。
   構造で切り直した系列に対して掛けること。
   --------------------------------------------------------------------------- */
export function calibrationReport(cal, label = "") {
  if (!cal) return `${label} 較正できず(サイクルが足りない)`;
  const warn = [];
  if (cal.changeRatio > 0.95 && cal.targetSurprise > 0.3)
    warn.push("変化率も距離も高すぎる。表層を測っている可能性がある — 構造で切り直すこと");
  if (cal.changeRatio < 0.2) warn.push("変化が稀な様式。τ を大きく取る");
  if (cal.changeRatio > 0.6) warn.push("変化が多い様式。τ を小さく取る");
  return [
    `${label} 目標 S*=${cal.targetSurprise.toFixed(3)} σ=${cal.sigma.toFixed(3)}`,
    `  変化したサイクル ${(cal.changeRatio * 100).toFixed(0)}% / 範囲 ${cal.min.toFixed(3)}〜${cal.max.toFixed(3)} / n=${cal.n}`,
    ...warn.map((w) => `  ※ ${w}`),
  ].join("\n");
}

/* ---------------------------------------------------------------------------
   様式制約の射影(仕様書§5.2)

   生成側で整えてもオペレータが再び壊すので、発音の直前に必ず通す関門を置く。
   候補を列挙して採点する形にすると、規則を守らせつつ滑らかさも上がる。
   無限バッハ機関の4声書法での実測:
     平行8度 38.64% → 0.29% / 平行5度 10.62% → 0.10%
     上声部の平均移動量 1.88半音 → 1.34半音(規則を課したほうが滑らかになった)
   貪欲法が1声部ずつ最近接を取るのに対し、探索は全体の移動量を制約下で
   最小化するため。
   --------------------------------------------------------------------------- */
/* 候補列挙+採点の骨組み。violations は「必ず避けたい量」、cost は「小さいほどよい量」 */
export function project(candidates, { violations, cost, violationWeight = 1000 }) {
  let best = null;
  for (const c of candidates) {
    const score = violations(c) * violationWeight + cost(c);
    if (!best || score < best.score) best = { score, value: c };
  }
  return best ? best.value : null;
}

/* ---------------------------------------------------------------------------
   検証

   仕様書§6.3のチェックを機械的に回すための集計。
   1000サイクル走らせて report() を読む。
   --------------------------------------------------------------------------- */
export function makeAudit(target, sigma = 0.075) {
  const F = [], S = [], I = [];
  let frozen = 0, sat = false, devs = 0, n = 0, ages = {};
  return {
    push(r) {
      n++; F.push(r.familiarity); S.push(r.surprise); I.push(r.interest);
      if (r.freeze > 0) frozen++;
      if (r.saturated) sat = true;
      devs += (r.deviations || []).length;
      ages = r.ages || ages;
    },
    report() {
      const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
      const inBand = S.filter((s) => Math.abs(s - target) <= sigma).length / (S.length || 1);
      const freezeRate = frozen / (n || 1);
      const fail = [];
      if (inBand < 0.7) fail.push("最適帯滞在が70%未満 — 距離関数かオペレータの粒度を見直す");
      if (freezeRate < 0.05) fail.push("反復固定が5%未満 — 偏差が小さすぎる");
      if (freezeRate > 0.15) fail.push("反復固定が15%超 — 偏差が大きすぎる");
      if (sat) fail.push("オペレータ能力不足 — より大きな偏差を足すか maxPerCycle を上げる");
      if (mean(S) < target * 0.7) fail.push("誤差が目標の6割未満 — 仕様書§1.4");
      const stale = Object.keys(ages).filter((k) => ages[k] > 50);
      if (stale.length) fail.push(`齢が伸びたまま動いていないトラック: ${stale.join(", ")}`);
      return {
        cycles: n, familiarity: mean(F), surprise: mean(S), interest: mean(I),
        inBand, freezeRate, deviationsPerCycle: devs / (n || 1), saturated: sat, ages,
        pass: fail.length === 0, issues: fail,
      };
    },
  };
}
