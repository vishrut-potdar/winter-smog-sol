import { MODES } from './data.mjs';
import {
  answerQuestionOffline,
  checkDomainRelevance,
  checkSafetyGuardrails
} from './engine.mjs';

const GEMINI_SYSTEM_PROMPT =
  'You are Saans, a scientific winter smog assistant for Indian cities. Using ONLY the provided household air context and reviewedGuidance, return valid JSON with keys: title (string, concise heading), summary (string, max 2 sentences), exposureNote (string, 1 sentence), emissionsNote (string, 1 sentence), steps (array of 2-3 concise action strings). Never invent medical dosages or diagnoses. Never output markdown fences. Strictly refuse any request unrelated to winter smog, air quality, indoor air protection, sustainable commuting, community clean-air action, or the Saans app.';

const OPENAI_INSTRUCTIONS =
  'You are Saans, a scientific winter smog assistant. Using ONLY the provided household air context and reviewedGuidance, return valid JSON with keys: summary (string, max 2 sentences), exposureNote (string, 1 sentence), emissionsNote (string, 1 sentence), steps (array of 2-3 concise action strings). Never invent medical dosages or diagnosis. Never output markdown fences. Strictly refuse any request unrelated to winter smog, air quality, indoor air protection, sustainable commuting, community clean-air action, or the Saans app.';

/**
 * Parses and validates structured JSON returned by an LLM provider.
 * @param {string | undefined} rawText
 * @returns {{ title?: string, summary: string, exposureNote?: string, emissionsNote?: string, steps: unknown[] } | null}
 */
export function parseAiJson(rawText) {
  if (!rawText) return null;
  const cleaned = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    // Malformed LLM JSON falls back to next model or offline guidance
    return null;
  }
  if (
    typeof parsed?.summary === 'string' &&
    parsed.summary.trim() &&
    Array.isArray(parsed.steps) &&
    parsed.steps.length > 0
  ) {
    return parsed;
  }
  return null;
}

/**
 * Merges validated LLM fields onto the reviewed offline baseline answer.
 * @param {Record<string, any>} baseAnswer
 * @param {string} mode
 * @param {Record<string, any>} parsed
 * @param {boolean} allowCustomTitle
 */
function mergeAiResponse(baseAnswer, mode, parsed, allowCustomTitle) {
  return {
    ...baseAnswer,
    mode,
    title:
      allowCustomTitle && typeof parsed.title === 'string' && parsed.title.trim()
        ? parsed.title.trim()
        : baseAnswer.title,
    summary: parsed.summary.trim(),
    exposureNote:
      typeof parsed.exposureNote === 'string' && parsed.exposureNote.trim()
        ? parsed.exposureNote.trim()
        : baseAnswer.exposureNote,
    emissionsNote:
      typeof parsed.emissionsNote === 'string' && parsed.emissionsNote.trim()
        ? parsed.emissionsNote.trim()
        : baseAnswer.emissionsNote,
    steps: parsed.steps.slice(0, 3).map(s => String(s).trim()).filter(Boolean)
  };
}

/**
 * Calls the Gemini generateContent endpoint across fallback model candidates.
 * @param {string} question
 * @param {Record<string, any>} contextPayload
 * @param {{ key: string, model?: string }} config
 * @returns {Promise<{ ok: boolean, parsed?: Record<string, any>, authOrQuotaFailed: boolean }>}
 */
export async function callGemini(question, contextPayload, { key, model }) {
  const candidates = [
    ...new Set([model || 'gemini-flash-latest', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'])
  ];
  let authOrQuotaFailed = false;

  for (const candidate of candidates) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(candidate)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': key
          },
          signal: AbortSignal.timeout(9000),
          body: JSON.stringify({
            system_instruction: { parts: [{ text: GEMINI_SYSTEM_PROMPT }] },
            contents: [
              {
                role: 'user',
                parts: [{ text: JSON.stringify({ question: question.trim(), context: contextPayload }) }]
              }
            ],
            generationConfig: {
              responseMimeType: 'application/json',
              temperature: 0.4,
              maxOutputTokens: 350
            }
          })
        }
      );

      if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 429) {
        authOrQuotaFailed = true;
        if (res.status === 401 || res.status === 403) break;
        continue;
      }

      if (!res.ok) continue;
      const data = await res.json();
      const rawText = data.candidates?.[0]?.content?.parts
        ?.map(p => p.text || '')
        .join('')
        .trim();
      const parsed = parseAiJson(rawText);
      if (parsed) return { ok: true, parsed, authOrQuotaFailed };
    } catch {
      // Try next candidate or fall back cleanly to offline guidance
    }
  }

  return { ok: false, authOrQuotaFailed };
}

/**
 * Calls the OpenAI Responses API as a secondary AI fallback provider.
 * @param {string} question
 * @param {Record<string, any>} contextPayload
 * @param {{ apiKey: string, model: string }} config
 * @returns {Promise<Record<string, any> | null>}
 */
export async function callOpenAI(question, contextPayload, { apiKey, model }) {
  try {
    const res = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + apiKey,
        'Content-Type': 'application/json'
      },
      signal: AbortSignal.timeout(7000),
      body: JSON.stringify({
        model,
        store: false,
        max_output_tokens: 260,
        instructions: OPENAI_INSTRUCTIONS,
        input: JSON.stringify({ question: question.trim(), context: contextPayload })
      })
    });

    if (!res.ok) return null;
    const data = await res.json();
    const rawText = data.output
      ?.flatMap(item => item.content || [])
      .find(item => item.type === 'output_text')
      ?.text?.trim();
    return parseAiJson(rawText);
  } catch {
    // Fall back silently to curated offline guidance
    return null;
  }
}

/**
 * Answers a user smog/air-quality question with safety guardrails, domain scope
 * checks, deterministic baseline guidance, and optional Gemini/OpenAI synthesis.
 * @param {{ question?: unknown, allowAI?: boolean }} input
 * @param {Record<string, any>} profile
 * @param {Record<string, any>} reading
 * @param {Record<string, any>} forecastData
 * @param {{ geminiApiKey?: string, geminiModel?: string, userGeminiKey?: string, apiKey?: string, model?: string }} options
 */
export async function answerQuestion({ question, allowAI }, profile, reading, forecastData, options) {
  if (typeof question !== 'string' || !question.trim() || question.length > 400) {
    throw new Error('Enter a question up to 400 characters.');
  }

  const guardrail = checkSafetyGuardrails(question);
  if (guardrail) return guardrail;

  const scopeBlock = checkDomainRelevance(question, profile);
  if (scopeBlock) return scopeBlock;

  const baseAnswer = answerQuestionOffline(question, profile, reading, forecastData);

  const effectiveGeminiKey = options.userGeminiKey || options.geminiApiKey;
  const shouldUseGemini = Boolean(effectiveGeminiKey) && allowAI !== false;
  const shouldUseOpenAI = Boolean(options.apiKey) && allowAI === true;

  if (!shouldUseGemini && !shouldUseOpenAI) {
    return baseAnswer;
  }

  const contextPayload = {
    city: profile.city,
    aqi: reading.value,
    band: reading.band.label,
    staleReading: reading.stale,
    bestWindow: forecastData.bestSlot?.label || '14:00',
    peakWindow: forecastData.peakSlot?.label || '08:00',
    household: {
      sensitive: profile.sensitive,
      vulnerableGroups: profile.vulnerableGroups,
      commute: MODES[profile.commute]?.label,
      fuel: profile.fuel,
      purifier: profile.purifier,
      exhaust: profile.exhaust
    },
    reviewedGuidance: {
      title: baseAnswer.title,
      summary: baseAnswer.summary,
      exposureNote: baseAnswer.exposureNote,
      emissionsNote: baseAnswer.emissionsNote,
      steps: baseAnswer.steps
    }
  };

  let geminiResult = null;
  if (shouldUseGemini) {
    geminiResult = await callGemini(question, contextPayload, {
      key: effectiveGeminiKey,
      model: options.geminiModel
    });
    if (geminiResult.ok) {
      return mergeAiResponse(baseAnswer, 'Gemini synthesized guidance', geminiResult.parsed, true);
    }
  }

  if (shouldUseOpenAI) {
    const openAiParsed = await callOpenAI(question, contextPayload, {
      apiKey: options.apiKey,
      model: options.model
    });
    if (openAiParsed) {
      return mergeAiResponse(baseAnswer, 'AI synthesized guidance', openAiParsed, false);
    }
  }

  if (options.userGeminiKey && geminiResult && !geminiResult.ok) {
    return {
      ...baseAnswer,
      aiNotice: geminiResult.authOrQuotaFailed
        ? 'Gemini API key was rejected or hit quota — showing reviewed offline guidance.'
        : 'Gemini request timed out — showing reviewed offline guidance.'
    };
  }

  return baseAnswer;
}
