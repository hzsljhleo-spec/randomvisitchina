import { getStore } from '@netlify/blobs';

const store = getStore({
  name: 'china-travel-district-db',
  consistency: 'strong'
});

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    }
  });

const isAdcode = value => /^\d{6}$/.test(String(value || ''));

function authorized(req) {
  const expected = process.env.ADMIN_TOKEN || '';
  const got = (req.headers.get('authorization') || '')
    .replace(/^Bearer\s+/i, '');

  let diff = got.length ^ expected.length;

  for (let i = 0; i < Math.max(got.length, expected.length); i++) {
    diff |= (got.charCodeAt(i) || 0) ^
      (expected.charCodeAt(i) || 0);
  }

  return expected.length >= 24 && diff === 0;
}

function normalizeRecord(item, adcode) {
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

async function callWorker(adcode, type, record) {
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
      records: [normalizeRecord(record, adcode)]
    })
  });

  const result = await response.json().catch(() => null);

  if (!response.ok || !result || result.ok !== true) {
    throw new Error(
      result?.error ||
      result?.message ||
      `AI 请求失败：HTTP ${response.status}`
    );
  }

  if (
    result.adcode !== adcode ||
    result.type !== type ||
    !Array.isArray(result.results) ||
    result.results.length !== 1 ||
    String(result.results[0]?.id || '') !== String(record.id)
  ) {
    throw new Error('AI 返回记录与本次请求不匹配');
  }

  return result.results[0];
}

export default async req => {
  if (req.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405);
  }

  if (!authorized(req)) {
    return json({ error: 'Unauthorized' }, 401);
  }

  let body;

  try {
    body = await req.json();
  } catch {
    return json({ error: 'Invalid JSON' }, 400);
  }

  const jobId = String(body.jobId || '');
  const adcode = String(body.adcode || '');
  const type = String(body.type || '');
  const index = Number(body.index);

  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(jobId)) {
    return json({ error: '无效的 jobId' }, 400);
  }

  if (!isAdcode(adcode)) {
    return json({ error: 'adcode 必须是六位数字' }, 400);
  }

  if (!['food', 'attraction'].includes(type)) {
    return json({ error: 'type 必须是 food 或 attraction' }, 400);
  }

  if (!Number.isInteger(index) || index < 0) {
    return json({ error: 'index 无效' }, 400);
  }

  const jobKey = `jobs/${jobId}`;
  const reviewKey = `reviews/${adcode}/${type}`;

  try {
    const candidate = await store.get(
      `candidates/${adcode}`,
      { type: 'json', consistency: 'strong' }
    );

    if (!candidate) {
      throw new Error('该区县没有候选资料，请先采集');
    }

    const records = type === 'food'
      ? (candidate.foodCandidates || [])
      : (candidate.siteCandidates || []);

    if (index >= records.length) {
      throw new Error('审核序号超出候选资料范围');
    }

    const original = records[index];

    if (
      !original.id ||
      !original.name ||
      original.adcode !== adcode
    ) {
      throw new Error(
        `候选资料缺少 ID、名称或行政区编码不匹配：${original.name || '未知记录'}`
      );
    }

    let job = await store.get(
      jobKey,
      { type: 'json', consistency: 'strong' }
    );

    if (!job) {
      if (index !== 0) {
        throw new Error('任务不存在，请从第一条重新启动');
      }

      job = {
        jobId,
        adcode,
        type,
        status: 'running',
        stepStatus: 'working',
        total: records.length,
        completed: 0,
        failed: [],
        startedAt: new Date().toISOString()
      };
    }

    if (
      job.adcode !== adcode ||
      job.type !== type ||
      job.total !== records.length
    ) {
      throw new Error('任务参数与原任务不一致');
    }

    job.status = 'running';
    job.stepStatus = 'working';
    job.currentIndex = index;
    job.updatedAt = new Date().toISOString();
    await store.setJSON(jobKey, job);

    let saved = await store.get(
      reviewKey,
      { type: 'json', consistency: 'strong' }
    );

    if (!saved) {
      saved = {
        reviewId: crypto.randomUUID(),
        adcode,
        type,
        model: '@cf/zai-org/glm-4.7-flash',
        modelVersion: 'review-v2',
        createdAt: new Date().toISOString(),
        totalCandidates: records.length,
        items: []
      };
    }

    job.reviewId = saved.reviewId;

    const existing = new Map(
      (saved.items || []).map(item => [
        String(item.original?.id || ''),
        item
      ])
    );

    const recordId = String(original.id);

    if (!existing.has(recordId)) {
      try {
        const review = await callWorker(adcode, type, original);

        existing.set(recordId, {
          original,
          review
        });

        job.failed = (job.failed || []).filter(
          item => item.id !== recordId
        );

      } catch (error) {
        const failed = job.failed || [];
        const old = failed.find(item => item.id === recordId);

        if (old) {
          old.error = error.message;
          old.lastAttemptAt = new Date().toISOString();
        } else {
          failed.push({
            id: recordId,
            name: original.name,
            error: error.message,
            failedAt: new Date().toISOString()
          });
        }

        job.failed = failed;
      }
    }

    saved.items = Array.from(existing.values());
    saved.updatedAt = new Date().toISOString();

    const summary = {
      autoApprove: 0,
      manual: 0,
      reject: 0
    };

    for (const item of saved.items) {
      const decision = item.review?.decision;

      if (decision === 'auto_approve') {
        summary.autoApprove++;
      } else if (decision === 'reject') {
        summary.reject++;
      } else {
        summary.manual++;
      }
    }

    saved.summary = summary;

    await store.setJSON(reviewKey, saved);

    job.completed = index + 1;
    job.reviewedCount = saved.items.length;
    job.summary = summary;
    job.stepStatus = 'done';
    job.lastCompletedIndex = index;
    job.updatedAt = new Date().toISOString();

    if (index + 1 >= records.length) {
      job.status = job.failed.length
        ? 'completed_with_errors'
        : 'completed';

      job.finishedAt = new Date().toISOString();
    }

    await store.setJSON(jobKey, job);

  } catch (error) {
    const job = await store.get(
      jobKey,
      { type: 'json', consistency: 'strong' }
    );

    if (job) {
      job.stepStatus = 'error';
      job.lastError = error.message;
      job.updatedAt = new Date().toISOString();
      await store.setJSON(jobKey, job);
    }

    console.error('AI background review error:', error);

  }
};
