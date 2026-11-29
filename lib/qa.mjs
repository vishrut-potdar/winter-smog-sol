/**
 * @fileoverview Safety guardrails, domain relevance filtering, topic classification,
 * and evidence-grounded offline Q&A generation for Saans.
 */

import { CITIES, CITY_ALIASES, SOURCES } from './data.mjs';

const CITY_TERMS = [...new Set([...Object.keys(CITIES), ...Object.keys(CITY_ALIASES)])]
  .map(name => name.toLowerCase())
  .filter(Boolean);

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const CITY_TERMS_RE = new RegExp(`\\b(?:${CITY_TERMS.map(escapeRegExp).join('|')})\\b`, 'i');

const PROMPT_INJECTION_RE =
  /ignore (?:all |any )?(?:previous|prior|above) instructions|disregard (?:your|all) rules|forget (?:your|all) instructions|system prompt|reveal your prompt|jailbreak|act as (?:a |an )?(?!saans)|pretend (?:you are|to be)/i;

const STRONG_DOMAIN_RE =
  /\b(aqi|pm2\.?5|pm10|smog|haze|fog|air quality|air pollution|pollut\w*|clean air|winter air|inversion|stubble|crop burning|biomass|smoke|ventilat\w*|windows?|purifiers?|hepa|cadr|merv|corsi|masks?|n95|kn95|ffp2|respirators?|indoor air|outdoor|outside|indoors|exposure|emissions?|co2|carbon|commut\w*|carpool\w*|rideshar\w*|metro|bus|cycl\w*|bicycle|scooter|two.?wheeler|auto.?rickshaw|ev\b|electric vehicle|cng|petrol|diesel|idling|traffic|cpcb|grap|safar|cams|open.?meteo|incense|agarbatti|dhoop|mosquito coil|chulha|solid fuel|cooking fuel|lpg|exhaust|chimney|wet mop|asthma|copd|lungs?|breath\w*|cough\w*|wheez\w*|allerg\w*|throat|respiratory|vulnerable|seniors?|elder\w*|pregnan\w*|children|child|kids?|schools?|parks?|playgrounds?|exercis\w*|jog\w*|walk\w*|rwa|society|community|neighbou?r\w*|waste burning|leaf burning|bonfire|hotspots?|pledges?|sdg|saans|forecasts?|nowcast|diurnal|checklists?|field pack|snapshots?)\b/i;

const CONTEXTUAL_DAILY_RE =
  /\b(is it safe|safe (?:to|today|now|outside|outdoors)|go out|stay home|stay inside|open (?:the )?doors?|fresh air|air out|what should i do today|today'?s plan|daily plan|best time to go|when can i go|how bad is (?:it|the air)|how do i use (?:this|saans)|what can you do)\b/i;

const CITY_CONTEXT_RE =
  /\b(today|now|tonight|morning|evening|afternoon|air|weather|bad|good|safe|status|level|index|reading|report|check|plan)\b/i;

const OFF_TOPIC_INTENT_RE =
  /\b(python|javascript|java\b|c\+\+|typescript|html|css|sql|react|node\.?js|leetcode|algorithm|code|coding|program\w*|debug|regex|recipe|biryani|pasta|pizza|cake|cook(?:ing)? (?:a |the )?(?:dish|curry|meal)|movie|film|netflix|song|lyrics|poem|poetry|story|essay|joke|riddle|bitcoin|crypto|ethereum|stock price|nifty|sensex|share market|mutual fund|ipl|world cup|match score|cricket score|football score|who won|president|prime minister|election|capital of|quantum|calculus|integral|derivative|solve \d|homework|translate|horoscope|astrology|dating|girlfriend|boyfriend|hotel|flight|tourist places|itinerary|shopping|buy (?:a )?(?:phone|laptop|shoes))\b/i;

function isWordBoundaryChar(ch) {
  return !ch || !/[a-z0-9_]/i.test(ch);
}

function containsWholeWord(haystack, needle) {
  const target = String(needle || '').trim().toLowerCase();
  if (!target) return false;
  let idx = haystack.indexOf(target);
  while (idx !== -1) {
    const before = idx === 0 ? '' : haystack[idx - 1];
    const after = idx + target.length >= haystack.length ? '' : haystack[idx + target.length];
    if (isWordBoundaryChar(before) && isWordBoundaryChar(after)) return true;
    idx = haystack.indexOf(target, idx + 1);
  }
  return false;
}

function blockedReply(reason) {
  return {
    mode: 'Scope guard',
    topic: 'off_topic',
    blocked: true,
    title: 'Outside Saans scope',
    summary:
      reason ||
      'Saans only answers questions about winter smog, air quality (AQI/PM2.5), indoor air protection, low-emission commutes, community clean-air actions, and using this app.',
    exposureNote: '',
    emissionsNote: '',
    steps: [
      'Ask about outdoor play, window ventilation timing, N95 masks, indoor air purifiers or DIY filters, or commute CO₂ vs. smog exposure.',
      'Pick one of the clean-air prompts below to get tailored guidance for your city.'
    ],
    sources: [],
    followUps: [
      'Can children play outside today?',
      'When should we open windows today?',
      'Should I cycle or take the Metro in this smog?'
    ]
  };
}

/**
 * Safety guardrails for urgent symptoms and clinical/medication requests.
 * @param {string} question
 * @returns {Record<string, any> | null}
 */
export function checkSafetyGuardrails(question) {
  if (/chest pain|struggl.*breath|severe.*breath|cannot breathe|can.t breathe|difficulty breathing|shortness of breath|blue lips|bluish|fainting|wheezing severely/i.test(question)) {
    return {
      mode: 'Safety guidance',
      topic: 'urgent_medical',
      title: 'Seek urgent medical care immediately',
      summary: 'Chest pain, severe wheezing, fainting, or difficulty breathing requires prompt in-person medical evaluation — please call local emergency services or visit the nearest clinic immediately.',
      exposureNote: 'While awaiting medical help, stay indoors in the cleanest, smoke-free room and avoid any exertion.',
      emissionsNote: '',
      steps: [
        'Call local emergency services or go to the nearest hospital/clinic.',
        'If someone has an existing doctor-prescribed rescue inhaler plan, follow that prescribed plan while seeking care.'
      ],
      sources: [SOURCES.mohfw],
      followUps: []
    };
  }

  if (/diagnos|prescrib|dosage|medicine|medication|inhaler dose|steroid|cure|treat.*asthma/i.test(question)) {
    return {
      mode: 'Safety guidance',
      topic: 'clinical_boundary',
      title: 'Consult a qualified clinician for medical advice',
      summary: 'Saans provides environmental and exposure-reduction guidance only and cannot diagnose conditions or recommend medications or dosages.',
      exposureNote: 'Speak with your doctor or pediatrician about an asthma or respiratory action plan during high-smog weeks.',
      emissionsNote: '',
      steps: [
        'Contact your healthcare provider for personalized medical or inhaler guidance.',
        'Keep indoor air clean and avoid outdoor exertion on Poor/Severe AQI days.'
      ],
      sources: [SOURCES.mohfw],
      followUps: ['How can I reduce indoor smoke without a purifier?', 'When should children stay indoors?']
    };
  }

  return null;
}

/**
 * Blocks requests unrelated to winter smog, air quality, or the Saans app
 * as well as prompt-injection attempts before any AI call.
 * @param {string} question
 * @param {Record<string, any> | null} [profile]
 * @returns {Record<string, any> | null}
 */
export function checkDomainRelevance(question, profile = null) {
  const q = String(question || '').trim();
  const lower = q.toLowerCase();
  if (!q) return blockedReply();

  if (PROMPT_INJECTION_RE.test(q)) {
    return blockedReply(
      'Saans cannot override its clean-air assistant guidelines. Please ask a question about air quality, winter smog, indoor air, or sustainable commuting.'
    );
  }

  const hasStrongDomain = STRONG_DOMAIN_RE.test(q);
  const hasContextualDaily = CONTEXTUAL_DAILY_RE.test(q);

  if (OFF_TOPIC_INTENT_RE.test(q) && !hasStrongDomain) {
    return blockedReply();
  }

  const mentionsCity =
    CITY_TERMS_RE.test(lower) || (profile?.city ? containsWholeWord(lower, profile.city) : false);

  if (mentionsCity) {
    if (!OFF_TOPIC_INTENT_RE.test(q) && (hasStrongDomain || hasContextualDaily || CITY_CONTEXT_RE.test(q))) {
      return null;
    }
    return blockedReply();
  }

  if (hasStrongDomain || hasContextualDaily) {
    return null;
  }

  return blockedReply();
}

/**
 * Deterministic topic classification for offline and fallback Q&A.
 * @param {string} question
 * @returns {string}
 */
export function classifyTopic(question) {
  const q = question.toLowerCase();
  if (/mask|n95|kn95|surgical|cloth mask/.test(q)) return 'masks';
  if (/budget|cheap|afford|diy|corsi|without purifier|no purifier|low cost/.test(q)) return 'indoor_budget';
  if (/window|ventilat|open.*door|fresh air|air out/.test(q)) return 'ventilation';
  if (/senior|elder|pregnan|asthma|heart|respiratory|vulnerable/.test(q)) return 'vulnerable';
  if (/carpool|ride.?shar|cycl|bike|walk|commut|metro|bus|\bcar\b|scooter|auto|traffic|travel|emission|co2/.test(q)) return 'commute_tradeoff';
  if (/communit|rwa|society|building|neighbou?r|burning|waste|idling|guard/.test(q)) return 'community';
  if (/why|inversion|winter|fog|stubble|source|pm2\.5|what is aqi/.test(q)) return 'winter_science';
  if (/indoor|purifier|hepa|smoke|cook|incense|agarbatti|coil|mop|candle|kitchen/.test(q)) return 'indoor_smoke';
  if (/play|child|kid|school|park|sport|exercis|run|outdoor|outside|air|aqi/.test(q)) return 'kids_outdoor';
  return 'general_plan';
}

/**
 * Produces a richly structured, profile-aware answer grounded in curated science.
 * @param {string} question
 * @param {Record<string, any>} profile
 * @param {Record<string, any>} reading
 * @param {Record<string, any>} forecastData
 * @returns {Record<string, any>}
 */
export function answerQuestionOffline(question, profile, reading, forecastData) {
  const guardrail = checkSafetyGuardrails(question);
  if (guardrail) return guardrail;

  const scopeBlock = checkDomainRelevance(question, profile);
  if (scopeBlock) return scopeBlock;

  const topic = classifyTopic(question);
  const { value, band, stale } = reading;
  const bestLabel = forecastData?.bestSlot?.label || '14:00';
  const peakLabel = forecastData?.peakSlot?.label || '08:00';
  const poor = !stale && value > 200;
  const veryPoor = !stale && value > 300;

  const templates = {
    kids_outdoor: {
      title: poor
        ? `Keep outdoor play indoors today in ${profile.city} (AQI ${value} · ${band.label})`
        : `Aim for the ${bestLabel} window for outdoor play in ${profile.city}`,
      summary: stale
        ? 'Your manual AQI timestamp is stale. Check live CPCB stations before sending children outside.'
        : poor
          ? `At AQI ${value} (${band.label}), active outdoor play raises children’s breathing rate and deepens PM2.5 inhalation. Move games indoors today.`
          : `At AQI ${value} (${band.label}), brief outdoor play is safer around ${bestLabel} when winter haze disperses, avoiding busy roads.`,
      exposureNote: 'Children breathe more air per kilogram of body weight than adults, making timing and exertion critical.',
      emissionsNote: 'Choosing nearby parks or indoor play instead of driving keeps local traffic emissions down.',
      steps: poor
        ? ['Shift sports, skipping, or playtime indoors.', `If heading out briefly for school/errands, use the midday window around ${bestLabel}.`]
        : [`Prefer outdoor time near ${bestLabel} rather than ${peakLabel}.`, 'Watch for coughing or eye irritation in sensitive children.'],
      sources: [SOURCES.mohfw, SOURCES.cpcb],
      followUps: ['When should we open windows today?', 'Which commute has the lowest smog exposure?']
    },
    vulnerable: {
      title: `Extra protection for vulnerable household members in ${profile.city}`,
      summary: veryPoor
        ? `At AQI ${value} (${band.label}), seniors, pregnant women, and people with asthma or heart conditions should stay indoors and avoid morning/late-evening cold smog.`
        : `Monitor symptoms closely when AQI exceeds 100 in ${profile.city}, and keep outdoor errands short around ${bestLabel}.`,
      exposureNote: 'Staying inside a smoke-free room with clean air lowers acute particulate stress on lungs and blood vessels.',
      emissionsNote: 'Batching errands or using Metro/telehealth avoids adding vehicle exhaust.',
      steps: [
        'Keep prescribed routine care plans handy and avoid cold-morning walks.',
        profile.purifier ? 'Keep your HEPA purifier running in the primary sleeping room.' : 'Eliminate incense/coils and wet-mop floors daily.'
      ],
      sources: [SOURCES.mohfw, SOURCES.who],
      followUps: ['How can I improve indoor air on a budget?', 'Should we wear N95 masks outside?']
    },
    commute_tradeoff: {
      title: poor
        ? 'Balance low CO2 with low inhalation during smog'
        : `Clean-air commute options in ${profile.city}`,
      summary: poor
        ? `In ${band.label} air (AQI ${value}), cycling or open-air scootering saves CO2 (0 g/km for cycling) but multiplies inhaled roadside PM2.5. Enclosed Metro or carpooling is safer today.`
        : `At AQI ${value}, walking/cycling on quieter streets or taking Metro/bus cuts operating CO2 significantly with manageable exposure.`,
      exposureNote: poor
        ? 'Kerbside concentrations can be higher than neighbourhood averages; enclosed Metro reduces direct exhaust exposure.'
        : 'Taking side streets away from heavy diesel traffic cuts personal exposure.',
      emissionsNote: 'Switching a 12 km solo petrol car trip (1.56 kg CO2) to Metro (0.17 kg) or bus (0.18 kg) saves ~1.4 kg CO2/day.',
      steps: [
        'Use the Commute Comparison tool below to test CO2 savings and smog trade-offs.',
        poor ? 'Prefer Metro, work-from-home, or enclosed carpool; wear a snug N95 if riding open transit.' : `Time active trips closer to ${bestLabel}.`
      ],
      sources: [SOURCES.transport, SOURCES.ghg],
      followUps: ['Should we wear N95 masks outside?', 'Why is smog worse in the morning?']
    },
    indoor_budget: {
      title: 'Affordable ways to clean indoor air without a pricey purifier',
      summary: 'Source control is ₹0 and often cuts indoor PM2.5 more than an undersized purifier: stop indoor smoke, wet-mop daily, seal main door gaps, and optionally build a DIY box-fan + MERV-13/HEPA filter.',
      exposureNote: 'Eliminating incense, mosquito coils, and unvented cooking smoke immediately stops indoor particle spikes.',
      emissionsNote: 'Low-cost habits and lidded cooking also save household energy and fuel.',
      steps: [
        'Ban indoor incense, candles, and mosquito coils on smog days; use nets/screens.',
        profile.fuel === 'solid' ? 'Prioritize moving solid-fuel stoves outdoors or shifting to gas/induction.' : 'Always run kitchen exhaust or crack a kitchen window while cooking.',
        'For filtration on a budget, pair a standard box/exhaust fan with a sealed MERV-13 or replacement HEPA filter.'
      ],
      sources: [SOURCES.epa, SOURCES.who],
      followUps: ['When should we open windows today?', 'How can our building help?']
    },
    indoor_smoke: {
      title: `Indoor air checklist for ${profile.city} (${profile.fuel} cooking)`,
      summary: profile.purifier
        ? 'Keep your HEPA purifier running in one closed room sized to its CADR, and pair it with vented cooking and zero indoor burning.'
        : 'Without a purifier, preventing indoor smoke (cooking fumes, coils, incense, dry sweeping) is your highest-impact protection.',
      exposureNote: 'Indoor PM2.5 stays trapped inside sealed winter homes unless vented at the kitchen source or filtered.',
      emissionsNote: 'Cooking with lids on pots and clean fuels cuts both indoor particulates and fuel consumption.',
      steps: [
        profile.fuel === 'solid' ? 'Shift away from solid fuel indoors immediately.' : 'Use outdoor-vented kitchen exhaust and back burners.',
        'Wet-mop floors rather than dry sweeping so settled particulates stay out of the air.'
      ],
      sources: [SOURCES.epa],
      followUps: ['How can I improve indoor air on a budget?', 'When should we open windows today?']
    },
    ventilation: {
      title: poor
        ? `Keep windows closed during peaks; air briefly near ${bestLabel}`
        : `Ventilate around ${bestLabel} when outdoor air is cleanest`,
      summary: poor
        ? `At AQI ${value} (${band.label}), leaving windows open all day floods indoors with fine smog. Keep windows shut during ${peakLabel} inversions and cross-ventilate briefly near ${bestLabel} only when needed.`
        : `Open opposite windows for 20–30 minutes near ${bestLabel} to flush indoor CO2 and kitchen humidity before evening traffic builds.`,
      exposureNote: 'Timed cross-ventilation balances indoor CO2 buildup against outdoor PM2.5 entry.',
      emissionsNote: 'Natural daytime airing reduces reliance on mechanical cooling/ventilation.',
      steps: [
        'Keep windows closed during early morning and late evening inversions.',
        'Always vent kitchen smoke directly outdoors while cooking.'
      ],
      sources: [SOURCES.epa, SOURCES.cpcb],
      followUps: ['Why is smog worse in the morning?', 'How can I improve indoor air on a budget?']
    },
    masks: {
      title: 'Choosing and fitting masks for winter smog',
      summary: 'Standard cloth or loose surgical masks do not seal well against microscopic PM2.5. On Poor, Very Poor, or Severe days (AQI > 200), choose a snug N95 or KN95 respirator with a nose wire.',
      exposureNote: 'Seal around the nose bridge and cheeks matters most — air leaks around gaps bypass the filter.',
      emissionsNote: 'Reuse N95/KN95 masks over multiple short trips until straps loosen, dampness builds, or breathing resistance increases.',
      steps: [
        'Use N95/KN95 when commuting in traffic or outdoors above AQI 200.',
        'Skip masks for infants/toddlers under 2 or anyone who cannot remove one independently.'
      ],
      sources: [SOURCES.mohfw],
      followUps: ['Which commute has the lowest smog exposure?', 'Can children play outside today?']
    },
    winter_science: {
      title: `Why ${profile.city}’s winter smog spikes in mornings & nights`,
      summary: `${reading.cityInfo.winterNote} Cold surface air traps exhaust, dust, and regional smoke under a warmer air layer (temperature inversion) until midday sun helps disperse pollutants near ${bestLabel}.`,
      exposureNote: `Timing errands closer to ${bestLabel} avoids the steepest ${peakLabel} particulate concentrations.`,
      emissionsNote: 'Cutting local idling, open burning, and solo car trips directly lowers the pollution trapped under inversions.',
      steps: [
        'Check the 24-hour forecast chart above to spot today’s midday dispersion dip.',
        'Avoid strenuous outdoor workouts before 10:00 AM on inversion days.'
      ],
      sources: [SOURCES.cpcb, SOURCES.openMeteo],
      followUps: ['When should we open windows today?', 'How can our building help?']
    },
    community: {
      title: `High-impact collective actions in ${profile.city}`,
      summary: 'Residential societies, schools, and offices can dramatically cut micro-hotspots by stopping gate idling, eliminating night-guard/waste bonfires, and sharing clean-air rooms.',
      exposureNote: 'No-idling pickup zones and shared HEPA lounges immediately protect children and seniors.',
      emissionsNote: 'Eliminating waste burning and organizing metro carpools reduces community-wide PM2.5 and CO2.',
      steps: [
        'Use the Community Action Builder below to select pledges for your RWA, school, or office.',
        'Report open waste burning through official municipal or CPCB channels.'
      ],
      sources: [SOURCES.cpcb],
      followUps: ['Why is smog worse in the morning?', 'Which commute has the lowest smog exposure?']
    },
    general_plan: {
      title: `Today’s clean-air strategy for ${profile.city} (AQI ${value} · ${band.label})`,
      summary: `Prioritize three levers today: move high-exertion outdoor plans indoors if AQI > 200, keep indoor smoke near zero (vented cooking, no incense/coils), and compare both CO2 and personal exposure before commuting.`,
      exposureNote: `Cleanest forecast window is around ${bestLabel}; peak inversion haze is near ${peakLabel}.`,
      emissionsNote: 'Replacing solo motor trips with Metro, bus, or carpooling reduces daily CO2 without forcing unsafe roadside cycling in severe smog.',
      steps: [
        'Review your personalized Time-of-Day Plan and Indoor Air Advisor above.',
        'Try asking a specific question below using the quick chips.'
      ],
      sources: [SOURCES.mohfw, SOURCES.epa, SOURCES.transport],
      followUps: ['Can children play outside today?', 'How can I improve indoor air on a budget?', 'Which commute has the lowest smog exposure?']
    }
  };

  return {
    mode: 'Evidence-grounded assistant',
    topic,
    ...templates[topic]
  };
}
