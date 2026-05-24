/**
 * AI 工具站 — 后端代理
 *
 * 安全说明：
 * - 此文件运行在 Vercel 服务器端，API Key 通过环境变量注入
 * - 前端无法看到此文件内容，也无法获取 API Key
 * - 所有请求通过此代理转发，Key 始终安全
 *
 * Vercel 部署前需要设置以下环境变量：
 * - LLM_API_KEY：你的上游 API Key（必填）
 * - LLM_BASE_URL：API 地址（选填，默认 https://api.deepseek.com）
 * - LLM_MODEL：模型名（选填，默认 deepseek-chat）
 *
 * 支持的 API（OpenAI 兼容格式）：
 * - DeepSeek：    https://api.deepseek.com                 → deepseek-chat
 * - 通义千问：    https://dashscope.aliyuncs.com/compatible  → qwen-turbo / qwen-plus
 * - 智谱 GLM：    https://open.bigmodel.cn/api/paas/v4      → glm-4-flash
 * - 零一万物：    https://api.lingyiwanwu.com/v1             → yi-lightning
 * - 百度千帆：    需用千帆的 OpenAI 兼容接口地址
 */

// 简单的内存频率限制（Vercel 冷启动会重置，但比没有好）
const rateLimitMap = new Map();

function getRateLimitKey(req) {
  // 用 IP + User-Agent 前缀做限流标识
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim()
    || req.headers['x-real-ip']
    || 'unknown';
  const ua = (req.headers['user-agent'] || '').slice(0, 30);
  return `${ip}_${ua}`;
}

function checkRateLimit(key) {
  const now = Date.now();
  const windowMs = 60 * 1000; // 1分钟窗口
  const maxRequests = 10;     // 每分钟最多10次

  const record = rateLimitMap.get(key);
  if (!record) {
    rateLimitMap.set(key, { count: 1, start: now });
    return { allowed: true };
  }

  if (now - record.start > windowMs) {
    // 窗口过期，重置
    rateLimitMap.set(key, { count: 1, start: now });
    return { allowed: true };
  }

  record.count++;
  if (record.count > maxRequests) {
    return { allowed: false, retryAfter: Math.ceil((windowMs - (now - record.start)) / 1000) };
  }

  return { allowed: true };
}

export default async function handler(req, res) {
  // -------------------------------------------------------
  // 1. 只允许 POST
  // -------------------------------------------------------
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // -------------------------------------------------------
  // 2. 限流
  // -------------------------------------------------------
  const limitKey = getRateLimitKey(req);
  const limitCheck = checkRateLimit(limitKey);
  if (!limitCheck.allowed) {
    return res.status(429).json({
      error: `Too many requests. Try again in ${limitCheck.retryAfter}s.`
    });
  }

  // -------------------------------------------------------
  // 3. 解析请求
  // -------------------------------------------------------
  const { message, mode } = req.body;

  if (!message || typeof message !== 'string') {
    return res.status(400).json({ error: 'Please provide a "message" field.' });
  }

  if (message.length > 5000) {
    return res.status(400).json({ error: 'Message too long (max 5000 characters).' });
  }

  // -------------------------------------------------------
  // 4. 读取环境变量（安全：密钥只在服务端）
  // -------------------------------------------------------
  const apiKey = process.env.LLM_API_KEY;
  const baseUrl = process.env.LLM_BASE_URL || 'https://api.deepseek.com';
  const model = process.env.LLM_MODEL || 'deepseek-chat';

  if (!apiKey) {
    return res.status(500).json({
      error: 'LLM_API_KEY not configured. Please set it in Vercel dashboard → Environment Variables.'
    });
  }

  // -------------------------------------------------------
  // 5. 根据 mode 选择不同的 system prompt
  // -------------------------------------------------------
  const systemPrompts = {
    paraphrase: 'You are a professional text rewriter. Rewrite the following text to be more clear, professional, and polished. Keep all original facts and meaning. Output ONLY the rewritten text, no explanations.',
    summarize: 'You are a professional summarizer. Summarize the following text concisely while keeping all key points. Output ONLY the summary.',
    translate_en: 'You are a professional translator. Translate the following Chinese text to natural English. Output ONLY the translation.',
    translate_zh: 'You are a professional translator. Translate the following English text to natural Chinese. Output ONLY the translation.',
  };

  const systemPrompt = systemPrompts[mode] || systemPrompts.paraphrase;

  // -------------------------------------------------------
  // 6. 调用上游 API（OpenAI 兼容格式）
  // -------------------------------------------------------
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000); // 30秒超时

    const response = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: message }
        ],
        temperature: 0.5,
        max_tokens: 3000,
        stream: false
      }),
      signal: controller.signal
    });

    clearTimeout(timeout);

    const data = await response.json();

    if (!response.ok) {
      const errorMsg = data.error?.message || `API returned status ${response.status}`;
      console.error('Upstream API error:', errorMsg);
      return res.status(502).json({
        error: `Upstream API error: ${errorMsg}`
      });
    }

    const result = data.choices?.[0]?.message?.content;
    if (!result) {
      return res.status(502).json({ error: 'Empty response from upstream API.' });
    }

    // 返回结果
    return res.status(200).json({
      result: result.trim(),
      model: data.model || model,
      usage: data.usage || null
    });

  } catch (error) {
    if (error.name === 'AbortError') {
      return res.status(504).json({ error: 'API request timed out. Please try again.' });
    }
    console.error('Proxy error:', error.message);
    return res.status(500).json({ error: 'Internal server error. Please try again later.' });
  }
}
