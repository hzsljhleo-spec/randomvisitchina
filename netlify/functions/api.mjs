
import { getStore } from '@netlify/blobs';

const store = getStore({
  name: 'china-travel-district-db',
  consistency: 'strong'
});

const FOOD_CATEGORIES = [
  '火锅', '烧烤', '面食', '地方小吃',
  '海鲜', '早茶', '甜品糕点', '其他'
];

const ATTRACTION_CATEGORIES = [
  '自然景观', '历史文化', '宗教文化',
  '城市休闲', '博物馆/文化场馆'
];

const FOOD_TYPES = ['local_specialty', 'local_restaurant'];
const ATTRACTION_TYPES = ['scenic_spot', 'cultural_site'];

const MAX_BATCH = 8;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    }
  });

const isAdcode = value => /^\d{6}$/.test(String(value || ''));

const isAdmin = req => {
  const expected = process.env.ADMIN_TOKEN || '';
  const got = (req.headers.get('authorization') || '')
    .replace(/^Bearer\s+/i, '');

  return expected.length >= 24 &&
    got.length === expected.length &&
    timingSafeEqual(got, expected);
};

function timingSafeEqual(a, b) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function routePath(req) {
  const p = new URL(req.url).pathname;
  const marker = p.indexOf('/api/');
  return marker >= 0
    ? p.slice(marker)
    : p.replace(/.*\/\.netlify\/functions\/api/, '/api');
}

async function readBody(req) {
  const text = await req.text();
  if (text.length > 1_000_000) {
    throw new Error('请求内容过大');
  }
  return text ? JSON.parse(text) : {};
}

function validReviewType(type) {
  return type === 'food' || type === 'attraction';
}

function getCandidateList(candidate, type) {
  if (!candidate) return [];
  return type === 'food'
    ? (candidate.foodCandidates || [])
    : (candidate.siteCandidates || []);
}

function normalizeWorkerRecord(item, adcode) {
  return {
    id: String(item.id || '').trim(),
    name: String(item.name || '').trim(),
    address: String(item.address || '').trim(),
    adcode: String(item.adcode || '').trim(),
    province: String(item.province || '').trim(),
    city: String(item.city || '').trim(),
    district: String(item.district || '').trim(),
    type: String(item.type || '').trim(),
    typecode: String(item.typecode || '').trim(),
    location: String(item.location || '').trim(),
    tag: String(item.tag || '').slice(0, 3000),
    rating: item.rating ?? null,
    cost: item.cost ?? null,
    keyword: String(item.keyword || '').trim(),
    source: String(item.source || '').trim(),
    photos: Array.isArray(item.photos)
      ? item.photos.slice(0, 2)
      : [],
    description: String(item.description || '').slice(0, 2000),
    targetAdcode: adcode
  };
}

async function callReviewWorker(adcode, type, records) {
  const baseUrl = (process.env.AI_REVIEW_WORKER_URL || '')
    .replace(/\/+$/, '');
  const secret = process.env.AI_REVIEW_WORKER_SECRET || '';

  if (!baseUrl || !secret) {
    throw new Error('AI 审核服务环境变量未配置');
  }

  const response = await fetch(`${baseUrl}/review`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'authorization': `Bearer ${secret}`
    },
    body: JSON.stringify({
      adcode,
      type,
      records
    })
  });

  const result = await response.json().catch(() => null);

  if (!response.ok || !result || result.ok !== true) {
    throw new Error(
      result?.error ||
      result?.message ||
      `AI 审核服务请求失败：HTTP ${response.status}`
    );
  }

  if (
    result.adcode !== adcode ||
    result.type !== type ||
    !Array.isArray(result.results) ||
    result.results.length !== records.length
  ) {
    throw new Error('AI 返回的数据不完整或与本次请求不匹配');
  }

  const originalIds = new Set(records.map(x => x.id));
  const returnedIds = new Set();

  for (const item of result.results) {
    if (
      !item ||
      !originalIds.has(String(item.id || '')) ||
      returnedIds.has(String(item.id || ''))
    ) {
      throw new Error('AI 返回了无效或重复的记录 ID');
    }
    returnedIds.add(String(item.id));
  }

  if (returnedIds.size !== originalIds.size) {
    throw new Error('AI 返回记录数量不一致');
  }

  return result;
}

function validateSelectedItem(item, type) {
  const category = String(item.category || '').trim();
  const recommendationType = String(item.recommendationType || '').trim();

  const allowedCategories = type === 'food'
    ? FOOD_CATEGORIES
    : ATTRACTION_CATEGORIES;

  const allowedTypes = type === 'food'
    ? FOOD_TYPES
    : ATTRACTION_TYPES;

  if (!allowedCategories.includes(category)) {
    throw new Error(`分类无效：${category || '未填写'}`);
  }

  if (!allowedTypes.includes(recommendationType)) {
    throw new Error(`推荐性质无效：${recommendationType || '未填写'}`);
  }

  return { category, recommendationType };
}

async function handleAIReview(req) {
  if (!isAdmin(req)) return json({ error: 'Unauthorized' }, 401);

  const body = await readBody(req);
  const adcode = String(body.adcode || '');
  const type = String(body.type || '');
  const offset = Number(body.offset || 0);
  const reviewId = String(body.reviewId || '');

  if (!isAdcode(adcode)) {
    return json({ error: 'adcode 必须是六位数字' }, 400);
  }

  if (!validReviewType(type)) {
    return json({ error: 'type 必须是 food 或 attraction' }, 400);
  }

  if (
    !Number.isInteger(offset) ||
    offset < 0 ||
    offset % MAX_BATCH !== 0
  ) {
    return json({ error: 'offset 必须是 0、8、16 等有效数字' }, 400);
  }

  const candidate = await store.get(
    `candidates/${adcode}`,
    { type: 'json', consistency: 'strong' }
  );

  if (!candidate) {
    return json({ error: '该行政区尚无候选资料，请先采集' }, 404);
  }

  const allCandidates = getCandidateList(candidate, type);
  const batch = allCandidates.slice(offset, offset + MAX_BATCH);

  if (!batch.length) {
    return json({ error: '当前批次没有待审核资料' }, 400);
  }

  for (const item of batch) {
    if (!item.id || !item.name || item.adcode !== adcode) {
      throw new Error(
        `候选资料存在缺少 ID、名称或行政区编码不匹配的记录：${item.name || '未知记录'}`
      );
    }
  }

  const key = `reviews/${adcode}/${type}`;
  let saved = await store.get(key, {
    type: 'json',
    consistency: 'strong'
  });

  let currentReviewId = reviewId;

  if (offset === 0) {
    currentReviewId = crypto.randomUUID();
    saved = {
      reviewId: currentReviewId,
      adcode,
      type,
      model: '@cf/zai-org/glm-4.7-flash',
      modelVersion: 'review-v2',
      createdAt: new Date().toISOString(),
      totalCandidates: allCandidates.length,
      items: []
    };
  } else {
    if (
      !saved ||
      !reviewId ||
      saved.reviewId !== reviewId
    ) {
      return json({
        error: '审核任务不存在或已过期，请从第一批重新开始'
      }, 409);
    }
  }

  const records = batch.map(item =>
    normalizeWorkerRecord(item, adcode)
  );

  const aiResult = await callReviewWorker(adcode, type, records);

  const newItems = batch.map(original => {
    const review = aiResult.results.find(
      x => String(x.id) === String(original.id)
    );

    return {
      original,
      review
    };
  });

  const existing = new Map(
    (saved.items || []).map(x => [
      String(x.original.id),
      x
    ])
  );

  for (const item of newItems) {
    existing.set(String(item.original.id), item);
  }

  saved.items = Array.from(existing.values());
  saved.updatedAt = new Date().toISOString();

  const counts = {
    autoApprove: 0,
    manual: 0,
    reject: 0
  };

  for (const item of saved.items) {
    const decision = item.review?.decision;
    if (decision === 'auto_approve') counts.autoApprove++;
    else if (decision === 'reject') counts.reject++;
    else counts.manual++;
  }

  saved.summary = counts;

  await store.setJSON(key, saved);

  return json({
    ok: true,
    reviewId: currentReviewId,
    adcode,
    type,
    offset,
    batchCount: batch.length,
    totalCandidates: allCandidates.length,
    reviewedCount: saved.items.length,
    totalBatches: Math.ceil(allCandidates.length / MAX_BATCH),
    summary: counts,
    message: '本批 AI 审核完成'
  });
}

async function handleGetAIReview(req) {
  if (!isAdmin(req)) return json({ error: 'Unauthorized' }, 401);

  const url = new URL(req.url);
  const adcode = url.searchParams.get('adcode') || '';
  const type = url.searchParams.get('type') || '';

  if (!isAdcode(adcode) || !validReviewType(type)) {
    return json({ error: '请提供有效的 adcode 和 type' }, 400);
  }

  const review = await store.get(
    `reviews/${adcode}/${type}`,
    { type: 'json', consistency: 'strong' }
  );

  return review
    ? json(review)
    : json({ error: '尚无 AI 审核记录' }, 404);
}

async function handleApprove(req) {
  if (!isAdmin(req)) return json({ error: 'Unauthorized' }, 401);

  const body = await readBody(req);
  const adcode = String(body.adcode || '');

  if (!isAdcode(adcode)) {
    return json({ error: 'adcode 必须是六位数字' }, 400);
  }

  const foods = Array.isArray(body.foods) ? body.foods : [];
  const sites = Array.isArray(body.sites) ? body.sites : [];

  if (foods.length < 3 || sites.length < 3) {
    return json({ error: '美食和景点都至少需要选择3条' }, 400);
  }

  const [foodReview, attractionReview] = await Promise.all([
    store.get(`reviews/${adcode}/food`, {
      type: 'json',
      consistency: 'strong'
    }),
    store.get(`reviews/${adcode}/attraction`, {
      type: 'json',
      consistency: 'strong'
    })
  ]);

  if (!foodReview || !attractionReview) {
    return json({ error: '请先完成该区县的美食和景点 AI 审核' }, 400);
  }

  if (
    body.foodReviewId !== foodReview.reviewId ||
    body.attractionReviewId !== attractionReview.reviewId
  ) {
    return json({ error: '审核记录已更新，请重新读取审核结果' }, 409);
  }

  const publishItems = (selected, savedReview, type) => {
    const source = new Map(
      (savedReview.items || []).map(x => [
        String(x.original.id),
        x
      ])
    );

    const seen = new Set();

    return selected.map((choice, index) => {
      const id = String(choice.id || '').trim();

      if (!id || seen.has(id)) {
        throw new Error(`${type}第${index + 1}条 ID 缺失或重复`);
      }
      seen.add(id);

      const entry = source.get(id);

      if (!entry) {
        throw new Error(`${type}记录不属于当前 AI 审核批次：${id}`);
      }

      const original = entry.original;
      const review = entry.review || {};

      if (
        original.adcode !== adcode ||
        String(original.name || '').trim() === '' ||
        String(original.address || '').trim() === ''
      ) {
        throw new Error(`${original.name || id} 缺少有效名称、地址或行政区编码`);
      }

      if (review.decision === 'reject') {
        throw new Error(`${original.name} 已被 AI 判定为拒绝，不能发布`);
      }

      const manualReason = String(
        choice.manualOverrideReason || ''
      ).trim();

      const isAutoApproved =
        review.decision === 'auto_approve' &&
        Number(review.score) >= 95;

      if (!isAutoApproved && manualReason.length < 5) {
        throw new Error(
          `${original.name} 需要人工复核，请填写至少5个字的人工确认理由`
        );
      }

      const { category, recommendationType } =
        validateSelectedItem(choice, type);

      if (
        type === 'food' &&
        recommendationType === 'local_specialty' &&
        manualReason.length < 5
      ) {
        throw new Error(
          `${original.name} 属于当地特色美食，必须填写人工核实理由`
        );
      }

      return {
        name: String(review.normalizedName || original.name).trim(),
        category,
        description: String(choice.description || '').trim(),
        address: String(original.address || '').trim(),
        rating: original.rating ?? null,
        recommendationType,
        note: String(choice.note || '').trim(),
        sourceId: id,
        source: String(original.source || '高德地图 POI'),
        manualVerificationNote: manualReason
      };
    });
  };

  const publishedFoods = publishItems(foods, foodReview, 'food');
  const publishedSites = publishItems(sites, attractionReview, 'attraction');

  const record = {
    districtName: String(body.districtName || '').trim(),
    cityName: String(body.cityName || '').trim(),
    foods: publishedFoods,
    sites: publishedSites,
    scope: '区县级推荐',
    verifiedAt: new Date().toISOString(),
    verificationNote: String(
      body.verificationNote ||
      '经 AI 初筛，并由管理员确认发布'
    ),
    reviewInfo: {
      foodReviewId: foodReview.reviewId,
      attractionReviewId: attractionReview.reviewId,
      foodModel: foodReview.model,
      attractionModel: attractionReview.model
    }
  };

  await store.setJSON(`approved/${adcode}`, record);

  return json({
    ok: true,
    adcode,
    foodCount: publishedFoods.length,
    siteCount: publishedSites.length,
    message: '区县级推荐已发布'
  });
}

export default async req => {
  const route = routePath(req);

  try {
    if (
      req.method === 'GET' &&
      route === '/api/health'
    ) {
      const items = await store.list({
        prefix: 'approved/'
      });

      return json({
        ok: true,
        amapConfigured: !!process.env.AMAP_WEB_KEY,
        adminConfigured: !!process.env.ADMIN_TOKEN,
        aiReviewConfigured: !!(
          process.env.AI_REVIEW_WORKER_URL &&
          process.env.AI_REVIEW_WORKER_SECRET
        ),
        approvedDistricts: items.blobs.length,
        storage: 'Netlify Blobs'
      });
    }

    if (
      req.method === 'GET' &&
      route === '/api/recommendations'
    ) {
      const adcode = new URL(req.url).searchParams.get('adcode');

      if (!isAdcode(adcode)) {
        return json({ error: '需要六位行政区划 adcode' }, 400);
      }

      const record = await store.get(
        `approved/${adcode}`,
        { type: 'json', consistency: 'strong' }
      );

      return record
        ? json({ adcode, approved: true, ...record })
        : json({
            adcode,
            approved: false,
            message: '该区县暂无已审核的专属推荐资料',
            foods: [],
            sites: []
          });
    }

    if (
      req.method === 'GET' &&
      route === '/api/admin/job'
    ) {
      if (!isAdmin(req)) return json({ error: 'Unauthorized' }, 401);

      const jobId = new URL(req.url).searchParams.get('jobId') || '';

      if (!/^[a-zA-Z0-9_-]{8,80}$/.test(jobId)) {
        return json({ error: '无效的 jobId' }, 400);
      }

      const job = await store.get(
        `jobs/${jobId}`,
        { type: 'json', consistency: 'strong' }
      );

      return job
        ? json(job)
        : json({ error: '任务不存在' }, 404);
    }

    if (
      req.method === 'GET' &&
      route === '/api/admin/candidates'
    ) {
      if (!isAdmin(req)) return json({ error: 'Unauthorized' }, 401);

      const adcode = new URL(req.url).searchParams.get('adcode');

      if (!isAdcode(adcode)) {
        return json({ error: '需要六位行政区划 adcode' }, 400);
      }

      const candidate = await store.get(
        `candidates/${adcode}`,
        { type: 'json', consistency: 'strong' }
      );

      return candidate
        ? json(candidate)
        : json({ error: '尚无候选资料' }, 404);
    }

    if (
      req.method === 'GET' &&
      route === '/api/admin/coverage'
    ) {
      if (!isAdmin(req)) return json({ error: 'Unauthorized' }, 401);

      const [approved, candidates, jobs] = await Promise.all([
        store.list({ prefix: 'approved/' }),
        store.list({ prefix: 'candidates/' }),
        store.list({ prefix: 'jobs/' })
      ]);

      return json({
        approvedDistricts: approved.blobs.length,
        candidateDistricts: candidates.blobs.length,
        jobs: jobs.blobs.length,
        approvedKeys: approved.blobs.map(
          x => x.key.replace('approved/', '')
        )
      });
    }

    if (
      req.method === 'POST' &&
      route === '/api/admin/ai-review'
    ) {
      return await handleAIReview(req);
    }

    if (
      req.method === 'GET' &&
      route === '/api/admin/ai-review'
    ) {
      return await handleGetAIReview(req);
    }

    if (
      req.method === 'POST' &&
      route === '/api/admin/approve'
    ) {
      return await handleApprove(req);
    }

    return json({ error: 'Not found' }, 404);
  } catch (error) {
    return json({
      error: error.message || 'Server error'
    }, 500);
  }
};

