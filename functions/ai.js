import { genkit, z } from 'genkit';
import { openAI } from '@genkit-ai/compat-oai/openai';
import { enableFirebaseTelemetry } from '@genkit-ai/firebase';

// Initialize Telemetry for Firebase/Google Cloud
enableFirebaseTelemetry();

// Initialize Genkit with OpenAI plugin
export const ai = genkit({
  plugins: [
    openAI(), // Will automatically use OPENAI_API_KEY from environment/secrets
  ],
});

// Correctly define the embedder reference using the plugin's helper
export const embedder = openAI.embedder('text-embedding-3-small');

/**
 * Normalizes a report into a text string for embedding.
 * EXPORTED for reuse in index.js
 */
export function extractRecordText(data) {
  const parts = [];
  if (data.type) parts.push(`סוג: ${data.type}`);
  if (data.meta?.deployment) parts.push(`תעסוקה: ${data.meta.deployment}`);
  if (data.meta?.sector) parts.push(`גזרה: ${data.meta.sector}`);
  if (data.meta?.force) parts.push(`כוח: ${data.meta.force}`);
  if (data.meta?.role) parts.push(`תפקיד: ${data.meta.role}`);
  if (data.exerciseDescription) parts.push(`תיאור: ${data.exerciseDescription}`);
  if (data.notes) parts.push(`הערות: ${data.notes}`);
  
  if (data.keep && data.keep.length) parts.push(`נקודות לשימור: ${data.keep.join(", ")}`);
  if (data.improve && data.improve.length) parts.push(`נקודות לשיפור: ${data.improve.join(", ")}`);

  return parts.join("\n");
}

/**
 * Does a record satisfy the user's filters? (mirrors the Firestore where() clauses)
 */
function matchesFilters(d, filters) {
  if (!filters) return true;
  if (filters.sector && d.meta?.sector !== filters.sector) return false;
  if (filters.type && d.type !== filters.type) return false;
  if (filters.role && d.meta?.role !== filters.role) return false;
  if (filters.force && d.meta?.force !== filters.force) return false;
  if (filters.deployment && d.meta?.deployment !== filters.deployment) return false;
  if (filters.dateRange?.start) {
    const created = d.createdAt?.toDate ? d.createdAt.toDate() : null;
    if (!created || created < new Date(filters.dateRange.start)) return false;
  }
  return true;
}

/**
 * Vector search with metadata filters.
 *
 * Firestore needs a dedicated composite *vector index* for every distinct combination of
 * filter fields (e.g. type + role), so a new combination used to fail with
 * "9 FAILED_PRECONDITION: Missing vector index configuration" - which the app showed as a
 * generic communication error. We first try the precise filtered query; if its index does
 * not exist we fall back to an unfiltered nearest-neighbour search (the base index) over a
 * wide candidate set and apply the same filters in code.
 */
async function retrieveNearestDocs(admin, questionVector, filters) {
  const TOP_K = 15;
  const vec = admin.firestore.FieldValue.vector(questionVector);
  const base = admin.firestore().collection('reviews');

  let filtered = base;
  let hasFilters = false;
  if (filters?.sector) { filtered = filtered.where('meta.sector', '==', filters.sector); hasFilters = true; }
  if (filters?.type) { filtered = filtered.where('type', '==', filters.type); hasFilters = true; }
  if (filters?.role) { filtered = filtered.where('meta.role', '==', filters.role); hasFilters = true; }
  if (filters?.force) { filtered = filtered.where('meta.force', '==', filters.force); hasFilters = true; }
  if (filters?.deployment) { filtered = filtered.where('meta.deployment', '==', filters.deployment); hasFilters = true; }
  if (filters?.dateRange?.start) {
    filtered = filtered.where('createdAt', '>=', new Date(filters.dateRange.start));
    hasFilters = true;
  }

  try {
    const snap = await filtered.findNearest('embedding', vec, { limit: TOP_K, distanceMeasure: 'COSINE' }).get();
    return snap.docs;
  } catch (err) {
    const missingIndex = err?.code === 9 || /FAILED_PRECONDITION|vector index/i.test(err?.message || '');
    if (!missingIndex) throw err;

    console.warn('[askInsights] Missing vector index for exact query - trying fallback vector indexes');
    // Fallback 1: bare embedding index (if deployed)
    if (hasFilters) {
      try {
        const snap = await base.findNearest('embedding', vec, { limit: 1000, distanceMeasure: 'COSINE' }).get();
        return snap.docs.filter(doc => matchesFilters(doc.data(), filters)).slice(0, TOP_K);
      } catch (e2) {
        if (!(e2?.code === 9 || /FAILED_PRECONDITION|vector index/i.test(e2?.message || ''))) throw e2;
      }
    }

    // Fallback 2: createdAt + embedding index (already exists in firestore.indexes.json)
    const sinceDate = filters?.dateRange?.start ? new Date(filters.dateRange.start) : new Date(0);
    const snap = await base
      .where('createdAt', '>=', sinceDate)
      .findNearest('embedding', vec, { limit: hasFilters ? 1000 : TOP_K, distanceMeasure: 'COSINE' })
      .get();
    return hasFilters
      ? snap.docs.filter(doc => matchesFilters(doc.data(), filters)).slice(0, TOP_K)
      : snap.docs;
  }
}

/**
 * Flow to answer questions based on reports.
 */
export const askInsights = ai.defineFlow(
  {
    name: 'askInsights',
    inputSchema: z.object({
      question: z.string(),
      filters: z.object({
        sector: z.string().nullable().optional(),
        type: z.string().nullable().optional(),
        role: z.string().nullable().optional(),
        dateRange: z.object({
          start: z.string().nullable().optional(),
          end: z.string().nullable().optional()
        }).nullable().optional(),
        force: z.string().nullable().optional(),
        deployment: z.string().nullable().optional()
      }).nullable().optional()
    }),
    authPolicy: async (auth) => {
      if (!auth) throw new Error('Unauthenticated');
      const adminSDK = (await import('firebase-admin')).default;
      const snap = await adminSDK.firestore().collection("admins").doc(auth.uid).get();
      if (!snap.exists) throw new Error('Permission denied: not an admin');
    },
  },
  async (input) => {
    const { question, filters } = input;
    
    // 1. Generate embedding for query
    const embeddingResponse = await ai.embed({
      embedder: embedder,
      content: question,
    });

    // Genkit 1.x can return vectors in a few ways depending on the plugin.
    // Based on logs, it returns an array of objects with an 'embedding' property.
    let questionVector;
    if (Array.isArray(embeddingResponse)) {
      questionVector = embeddingResponse[0].embedding || embeddingResponse[0].vector;
    } else if (embeddingResponse.values) {
      questionVector = embeddingResponse.values;
    }

    if (!questionVector || questionVector.length < 100) {
      console.error('Unexpected embedding format:', JSON.stringify(embeddingResponse).substring(0, 200));
      throw new Error(`Failed to generate a valid embedding vector. Received dimension: ${questionVector?.length || 0}`);
    }

    console.log(`[Flow] Successfully generated embedding. Dimension: ${questionVector.length}`);

    // 2. Hybrid Retrieval (Filters + Vector)
    const admin = (await import('firebase-admin')).default;
    const docs = await retrieveNearestDocs(admin, questionVector, filters);
    const records = docs.map(doc => {
      const d = doc.data();
      return {
        id: doc.id,
        date: d.createdAt?.toDate().toISOString().split('T')[0] || 'Unknown',
        type: d.type,
        text: extractRecordText(d)
      };
    });

    if (records.length === 0) {
      return {
        answer: "לא נמצא מספיק מידע להפקת תובנות",
        confidence: "נמוך",
        sources: []
      };
    }

    // 3. LLM Generation with Strict Prompt
    const { text: answer } = await ai.generate({
      model: openAI.model('gpt-4o'),
      prompt: `
      אתה אנליסט מבצעי של גדוד 8109. תפקידך להפיק תובנות מדוחות מבצעיים.
      
      הוראות מחמירות:
      1. ענה אך ורק על בסיס הרשומות המצורפות.
      2. אם אין מספיק מידע כדי לענות בצורה מקצועית, אמור במפורש: "לא נמצא מספיק מידע להפקת תובנות".
      3. אל תמציא עובדות או דמויות.
      4. וודא שהתשובה בעברית תקנית ומקצועית.
      
      לוגיקת תובנות:
      - בצע Clustering (קיבוץ) של בעיות חוזרות על פני רשומות שונות.
      - דרג את התובנות לפי תדירות הופעה והשפעה מבצעית.
      - אל תחזיר סיכומים גנריים.
      
      מבנה התשובה (חובה):
      1. תובנות מרכזיות (3–5 תובנות מנומקות)
      2. דוגמאות מהשטח (ציין תאריכים וסוגי פעילות)
      3. רמת ביטחון (גבוה/בינוני/נמוך)
      
      השאלה: ${question}
      
      הרשומות:
      ${JSON.stringify(records, null, 2)}
      `,
    });

    return {
      answer,
      records: records // For Admin Debug Mode
    };
  }
);
