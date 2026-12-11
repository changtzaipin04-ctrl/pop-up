// api/album.js — Apple Music 앨범 커버 + 실제 픽셀 색상 추출 (sharp 사용)
const sharp = require('sharp');

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.status(200).end(); return; }
  if (req.method !== 'POST') { res.status(405).end(); return; }

  let body = req.body || {};
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch(e) {} }
  const query = body.query;

  try {
    // ── 모드 A: 후보 목록 { mode: 'search', query } ──
    if (body.mode === 'search') {
      if (!query) { res.status(400).json({ error: 'query 없음' }); return; }
      const seen = new Set();
      const candidates = [];
      const add = (results, country, bonus = 0) => {
        for (const r of results) {
          if (!r.artworkUrl100 || seen.has(r.collectionId)) continue;
          seen.add(r.collectionId);
          candidates.push({
            collectionId: r.collectionId,
            country,
            albumName: r.collectionName,
            artistName: r.artistName,
            year: (r.releaseDate || '').slice(0, 4),
            trackCount: r.trackCount || 0,
            thumb: r.artworkUrl100.replace('100x100bb', '200x200bb'),
            _score: matchScore(query, r) + bonus
          });
        }
      };
      for (const country of COUNTRIES) {
        add(await itunesSearch(query, country, 10), country);
        if (candidates.some(c => c._score >= 2)) break; // 아티스트가 맞는 결과가 있으면 충분
      }
      // "IVE I AM"처럼 전체 검색어가 엉뚱한 앨범만 내면 첫 단어(아티스트 추정)로 재검색.
      // 재검색 결과에 +1 가산 → 한글 아티스트명("아이브 ...")이라 이름 매칭이 안 돼도 엉뚱한 결과보다 위로
      const first = query.trim().split(/\s+/)[0];
      if (!candidates.some(c => c._score >= 2) && first && first !== query.trim()) {
        add(await itunesSearch(first, COUNTRIES[0], 25), COUNTRIES[0], 1);
      }
      candidates.sort((a, b) => b._score - a._score); // 안정 정렬: 같은 점수는 iTunes 순서 유지
      res.status(200).json({
        ok: true, query,
        candidates: candidates.slice(0, 6).map(({ _score, ...c }) => c)
      });
      return;
    }

    // ── 모드 B: 선택한 앨범 { collectionId, country } / 모드 C(기존): { query } → 1번 결과 ──
    let result = null;
    if (body.collectionId) {
      const id = String(body.collectionId);
      const country = COUNTRIES.includes(body.country) ? body.country : COUNTRIES[0];
      if (!/^\d+$/.test(id)) { res.status(400).json({ error: 'collectionId 형식 오류' }); return; }
      const r = await fetch(`https://itunes.apple.com/lookup?id=${id}&entity=album&country=${country}`,
        { headers: { 'User-Agent': 'Mozilla/5.0' } });
      const data = await r.json();
      result = (data.results || []).find(x => x.wrapperType === 'collection') || null;
    } else {
      if (!query) { res.status(400).json({ error: 'query 없음' }); return; }
      for (const country of COUNTRIES) {
        const results = await itunesSearch(query, country, 3);
        if (results[0]) { result = results[0]; break; }
      }
    }
    if (!result || !result.artworkUrl100) {
      res.status(404).json({ error: '앨범을 찾을 수 없습니다', query });
      return;
    }

    // ── 2. 고해상도 커버 URL (600x600) ──
    const coverUrl = result.artworkUrl100
      .replace('100x100bb', '600x600bb')
      .replace('/100x100/', '/600x600/');

    // ── 3. 이미지 다운로드 ──
    const imgRes = await fetch(coverUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!imgRes.ok) { res.status(502).json({ error: '이미지 다운로드 실패' }); return; }
    const imgBuf = Buffer.from(await imgRes.arrayBuffer());

    // ── 4. sharp로 실제 픽셀 디코딩 후 색상 추출 ──
    // 이미지를 100x100으로 리사이즈 → raw RGB 픽셀 추출
    const { data: pixels, info } = await sharp(imgBuf)
      .resize(100, 100, { fit: 'fill' })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const palette = kmeans(pixels, info.width, info.height, 6);

    // ── 5. base64 인코딩 (프론트 표시용, 원본 이미지) ──
    const contentType = imgRes.headers.get('content-type') || 'image/jpeg';
    const base64 = imgBuf.toString('base64');

    res.status(200).json({
      ok: true,
      coverUrl,
      source: 'Apple Music',
      collectionId: result.collectionId,
      albumName: result.collectionName,
      artistName: result.artistName,
      year: (result.releaseDate || '').slice(0, 4),
      palette,
      imageData: `data:${contentType};base64,${base64}`
    });

  } catch(e) {
    res.status(500).json({ error: e.message });
  }
};

// 한국에는 iTunes Store가 없어 country=kr 검색은 항상 0건 → us, jp 순으로 검색
const COUNTRIES = ['us', 'jp'];

// 검색어와 결과의 일치도: 아티스트 일치 2점 + 앨범명 단어 일치 1점씩
function matchScore(query, r) {
  const q = query.toLowerCase();
  const artist = (r.artistName || '').toLowerCase();
  const artistWords = artist.split(/[\s,&]+/).filter(Boolean);
  const toks = q.split(/\s+/).filter(t => t.length >= 2);
  let score = 0;
  if ((artist && q.includes(artist)) || toks.some(t => artistWords.includes(t))) score += 2;
  const album = (r.collectionName || '').toLowerCase();
  toks.forEach(t => { if (!artistWords.includes(t) && album.includes(t)) score += 1; });
  return score;
}

async function itunesSearch(term, country, limit) {
  const r = await fetch(
    `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&media=music&entity=album&limit=${limit}&country=${country}`,
    { headers: { 'User-Agent': 'Mozilla/5.0' } }
  );
  const data = await r.json();
  return data.results || [];
}

// ── k-means 색상 추출 (실제 RGB 픽셀) ──
function kmeans(rawPixels, width, height, k = 6) {
  // 픽셀 배열 구성 (R,G,B 순)
  const pixels = [];
  for (let i = 0; i < rawPixels.length; i += 3) {
    const r = rawPixels[i], g = rawPixels[i+1], b = rawPixels[i+2];
    // 너무 흰색(배경) 제외
    if (r > 245 && g > 245 && b > 245) continue;
    // 너무 어두운 픽셀 제외 (순검정)
    if (r < 8 && g < 8 && b < 8) continue;
    pixels.push([r, g, b]);
  }

  // 픽셀이 너무 적으면 흰/검 포함
  const allPixels = [];
  if (pixels.length < 200) {
    for (let i = 0; i < rawPixels.length; i += 3) {
      allPixels.push([rawPixels[i], rawPixels[i+1], rawPixels[i+2]]);
    }
  }
  const pts = pixels.length >= 200 ? pixels : allPixels;

  if (pts.length === 0) return ['#FFFFFF','#000000','#FF0000','#00FF00','#0000FF','#FFFF00'];

  // 균등 초기 중심점
  let centers = Array.from({ length: k }, (_, ki) =>
    [...pts[Math.floor(ki * pts.length / k)]]
  );

  for (let iter = 0; iter < 25; iter++) {
    const clusters = Array.from({ length: k }, () => []);
    for (const p of pts) {
      let best = 0, bestD = Infinity;
      for (let ci = 0; ci < k; ci++) {
        const c = centers[ci];
        const d = (p[0]-c[0])**2 + (p[1]-c[1])**2 + (p[2]-c[2])**2;
        if (d < bestD) { bestD = d; best = ci; }
      }
      clusters[best].push(p);
    }
    const newCenters = clusters.map((cl, ci) => {
      if (!cl.length) return centers[ci];
      return [
        Math.round(cl.reduce((s,p)=>s+p[0],0)/cl.length),
        Math.round(cl.reduce((s,p)=>s+p[1],0)/cl.length),
        Math.round(cl.reduce((s,p)=>s+p[2],0)/cl.length)
      ];
    });
    // 수렴 체크
    const diff = newCenters.reduce((s,c,i)=>
      s + Math.abs(c[0]-centers[i][0]) + Math.abs(c[1]-centers[i][1]) + Math.abs(c[2]-centers[i][2]), 0);
    centers = newCenters;
    if (diff < 3) break;
  }

  // 클러스터 크기로 정렬 (대표색 우선)
  const clusters2 = Array.from({ length: k }, () => 0);
  for (const p of pts) {
    let best = 0, bestD = Infinity;
    for (let ci = 0; ci < k; ci++) {
      const c = centers[ci];
      const d = (p[0]-c[0])**2 + (p[1]-c[1])**2 + (p[2]-c[2])**2;
      if (d < bestD) { bestD = d; best = ci; }
    }
    clusters2[best]++;
  }

  // 채도 × 클러스터 크기 점수로 정렬
  const scored = centers.map((c, i) => {
    const max = Math.max(...c), min = Math.min(...c);
    const sat = max > 0 ? (max - min) / max : 0;
    const brightness = (max + min) / 2 / 255;
    // 너무 밝거나 어두운 건 감점
    const brightPenalty = brightness > 0.92 ? 0.2 : (brightness < 0.05 ? 0.3 : 1.0);
    const score = (sat * 0.5 + clusters2[i] / pts.length * 0.5) * brightPenalty;
    return { c, score, size: clusters2[i] };
  });
  scored.sort((a, b) => b.score - a.score);

  // 상위 5개 반환
  return scored.slice(0, 5).map(({ c }) =>
    '#' + c.map(v => Math.min(255, Math.max(0, v)).toString(16).padStart(2, '0').toUpperCase()).join('')
  );
}
