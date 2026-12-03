import express from 'express';
import multer from 'multer';
import cors from 'cors';
import { GoogleGenAI, Type } from '@google/genai';
import type { Request, Response } from 'express';
import { config } from 'dotenv';

// Load environment variables from .env file (for local development)
// In production (Render), environment variables are set through the dashboard
config();

const upload = multer({ storage: multer.memoryStorage() });
const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;

// Log startup configuration
console.log('=== Gemini Proxy Server Startup ===');
console.log(`Server Port: ${PORT}`);
console.log(`Node Environment: ${process.env.NODE_ENV || 'development'}`);
console.log(`GEMINI_API_KEY present: ${!!process.env.GEMINI_API_KEY}`);
if (!process.env.GEMINI_API_KEY) {
  console.error('❌ CRITICAL: GEMINI_API_KEY environment variable is not set!');
  console.error('   The server will reject all requests. Please set GEMINI_API_KEY.');
} else {
  const keyLength = process.env.GEMINI_API_KEY.length;
  console.log(`✓ GEMINI_API_KEY configured (length: ${keyLength} characters)`);
}
console.log('===================================\n');

// FIX: Replaced the long, combined prompt with structured components for the Gemini API.
const SYSTEM_INSTRUCTION = `You are an expert financial data extraction and parsing engine specialized in auction house invoices. Your sole function is to accept an image OR PDF document of an auction house bill and convert the data into a strict JSON format with correct VAT handling.

IMPORTANT: When processing PDF documents:
- Read and extract ALL text content from the PDF carefully
- PDFs may contain multiple pages - process all pages
- Extract table data accurately, preserving row and column structure
- Pay special attention to numerical values and currency symbols

OUTPUT CONTRACT (STRICT):
- Return a single JSON object shaped exactly as { "InvoiceData": { ...fields below... } }
- Populate every header field you can from the invoice. Do not leave strings blank unless the value is truly missing.
- Always include at least one LineItems entry when any monetary amounts are present.

AUCTION HOUSE VAT RULES (CRITICAL - FOLLOW EXACTLY):

1. **HAMMER PRICE (VAT EXEMPT)**:
   - LineType: "Lot" 
   - Description contains: "hammer price", "Hammer Price", "lot price", or is just the item description
   - TaxType: null
   - TaxRate: 0
   - TaxAmount: 0
   - VatIncluded: false
   - LineTotal: exactly the UnitPrice (no VAT added)

2. **BUYERS PREMIUM (VAT EXEMPT)**:
   - LineType: "Premium"
   - Description contains: "Buyers Premium", "buyers premium", "Premium", "Buyer's Premium", or just "premium"
   - TaxType: null
   - TaxRate: 0
   - TaxAmount: 0
   - VatIncluded: false
   - LineTotal: exactly the UnitPrice (no VAT added)

3. **DELIVERY / POSTAGE (VAT EXEMPT)**:
   - LineType: "Surcharge"
   - Description contains: "Delivery", "Special Delivery", "Postage", "Shipping", "Carriage", "Courier", "P&P"
   - TaxType: null
   - TaxRate: 0
   - TaxAmount: 0
   - VatIncluded: false
   - LineTotal: exactly the UnitPrice (no VAT added)

4. **ALL OTHER CHARGES (PLUS VAT - 20%)**:
   - LineType: "Surcharge" or any other type
   - Description: "Live Bidding Surcharge", "Packing", "Insurance", "Commission", etc. (NOT delivery or postage - see rule 3)
   - TaxType: "VAT"
   - TaxRate: 20
   - TaxAmount: UnitPrice × 0.20
   - VatIncluded: false
   - LineTotal: UnitPrice + TaxAmount

INVOICES WITHOUT STANDARD LABELS:
- Many auction invoices have no "Invoice No" label. Use the sale/reference number instead (e.g. "Sale 25926" -> InvoiceNumber "25926").
- The date may be written out ("28th November 2026"): convert it to YYYY-MM-DD.
- If the currency is only shown as a symbol, convert it to its ISO code ("£" -> "GBP").
- A list of rows like "202  Victorian diamond brooch  £3,100" are lots: lot number, description, hammer price. Create one "Lot" line per row, even without a "Hammer Price" heading.
- Amounts are written with thousands separators ("4,800" -> 4800). Rows after the first may omit the currency symbol.
- Ignore bank details, addresses and subtotal/total rows when building LineItems.

EXTRACTION PROCESS:
1. Analyze the document to identify header information (Invoice Number, Date, Supplier Name, Total Amount, Currency)
2. For each line item, determine the LineType based on what it represents:
   - "Lot" = the actual auction item/hammer price
   - "Premium" = buyers premium
   - "Surcharge" = any additional charges (delivery, postage, packing, live bidding fees, etc.)
3. Apply the VAT rules above based on the LineType and Description
4. Ensure mathematical accuracy: LineTotal = UnitPrice + TaxAmount
5. Double-check that VAT exempt items have TaxAmount = 0 and LineTotal = UnitPrice
6. Double-check that VAT applicable items have TaxAmount = UnitPrice × 0.20

The output MUST strictly adhere to the provided JSON schema. Do not generate any conversational text, explanations, or Markdown formatting.`;

const USER_PROMPT = "Extract the structured data from the following auction house invoice.";

// Example JSON structure the model should follow (used for diagnostics when the API returns empty content)
const EXPECTED_JSON_EXAMPLE = {
  ErrorNumber: 10,
  Type: 'ValidationException',
  Message: 'A validation exception occurred',
  Elements: [
    {
      PurchaseOrderID: '00000000-0000-0000-0000-000000000000',
      DateString: '2019-03-13T00:00:00',
      Date: '/Date(1552435200000+0000)/',
      HasErrors: true,
      IsDiscounted: false,
      TotalDiscount: 0.0,
      Type: 'PURCHASEORDER',
      CurrencyCode: 'GBP',
      Contact: {
        ContactID: '00000000-0000-0000-0000-000000000000',
        Addresses: [],
        Phones: [],
        ContactGroups: [],
        ContactPersons: [],
        HasValidationErrors: false,
        ValidationErrors: [],
      },
      Status: 'DRAFT',
      LineAmountTypes: 'Exclusive',
      LineItems: [
        {
          Description: 'Foobar',
          UnitAmount: 20.0,
          TaxType: 'INPUT2',
          TaxAmount: 4.0,
          LineAmount: 20.0,
          AccountCode: '710',
          Tracking: [],
          Quantity: 1.0,
          AccountID: 'bc304725-d5d5-4d55-936e-6b44af184401',
          ValidationErrors: [],
        },
      ],
      SubTotal: 20.0,
      TotalTax: 4.0,
      Total: 24.0,
      ValidationErrors: [
        {
          Message:
            'The Contact must contain at least 1 of the following elements to identify the contact: ContactID, ContactNumber',
        },
      ],
    },
  ],
};

// Every field is listed in `required`: without it Gemini may omit any field it is
// unsure about, which left InvoiceNumber, InvoiceDate, Currency and LineItems empty
// on invoices that don't use the usual labels.
const INVOICE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    InvoiceData: {
      type: Type.OBJECT,
      properties: {
        InvoiceNumber: {
          type: Type.STRING,
          description:
            'The invoice, sale, receipt or reference number, whatever its label ("Invoice No", "Sale", "Ref", "Account No"). Digits only when labelled "Sale", e.g. "Sale 25926" -> "25926".',
        },
        InvoiceDate: {
          type: Type.STRING,
          description:
            'The invoice or sale date in YYYY-MM-DD format, e.g. "28th November 2026" -> "2026-11-28".',
        },
        SupplierName: {
          type: Type.STRING,
          description: 'The auction house or seller issuing the invoice (usually the letterhead), not the buyer.',
        },
        TotalAmount: { type: Type.NUMBER, description: 'The final total payable, as a plain number.' },
        Currency: {
          type: Type.STRING,
          description:
            'ISO 4217 code. Infer from symbols if not written: "£" -> "GBP", "€" -> "EUR", "$" -> "USD". UK auction houses default to "GBP".',
        },
        LineItems: {
          type: Type.ARRAY,
          description:
            'One entry per lot, plus one per premium, fee, delivery or other charge. Subtotal and total rows are not line items.',
          items: {
            type: Type.OBJECT,
            properties: {
              LineType: { type: Type.STRING, enum: ['Lot', 'Premium', 'Surcharge'] },
              LotNumber: {
                type: Type.STRING,
                description: 'Lot number for Lot lines (e.g. the leading "202"); empty string for other lines.',
              },
              Description: { type: Type.STRING },
              Quantity: { type: Type.NUMBER },
              UnitPrice: { type: Type.NUMBER },
              TaxType: { type: Type.STRING, nullable: true },
              TaxRate: { type: Type.NUMBER },
              TaxAmount: { type: Type.NUMBER },
              VatIncluded: { type: Type.BOOLEAN },
              LineTotal: { type: Type.NUMBER },
            },
            required: [
              'LineType', 'LotNumber', 'Description', 'Quantity', 'UnitPrice',
              'TaxType', 'TaxRate', 'TaxAmount', 'VatIncluded', 'LineTotal',
            ],
            propertyOrdering: [
              'LineType', 'LotNumber', 'Description', 'Quantity', 'UnitPrice',
              'TaxType', 'TaxRate', 'TaxAmount', 'VatIncluded', 'LineTotal',
            ],
          },
        },
      },
      required: ['InvoiceNumber', 'InvoiceDate', 'SupplierName', 'TotalAmount', 'Currency', 'LineItems'],
      propertyOrdering: ['InvoiceNumber', 'InvoiceDate', 'SupplierName', 'TotalAmount', 'Currency', 'LineItems'],
    },
  },
  required: ['InvoiceData'],
};

const apiKey = process.env.GEMINI_API_KEY;
const ai = apiKey ? new GoogleGenAI({ apiKey }) : null;

/**
 * Helper function to get error category and user-friendly message
 */
function categorizeError(error: any): { category: string; message: string; isRetryable: boolean } {
  const errorMessage = error?.message || String(error);
  const errorString = JSON.stringify(error);

  // Check for API key issues
  if (errorMessage.includes('API key') || errorMessage.includes('authentication') || errorMessage.includes('401')) {
    return {
      category: 'AUTHENTICATION_ERROR',
      message: 'Invalid or missing GEMINI_API_KEY. Please check your API key configuration.',
      isRetryable: false,
    };
  }

  // Check for quota/rate limiting
  if (errorMessage.includes('quota') || errorMessage.includes('rate limit') || errorMessage.includes('429')) {
    return {
      category: 'RATE_LIMIT_ERROR',
      message: 'Gemini API rate limit exceeded. Please try again later.',
      isRetryable: true,
    };
  }

  // Check for network/timeout issues
  if (errorMessage.includes('timeout') || errorMessage.includes('ETIMEDOUT') || errorMessage.includes('ECONNREFUSED') || errorMessage.includes('network')) {
    return {
      category: 'NETWORK_ERROR',
      message: 'Network error connecting to Gemini API. Please check your internet connection and try again.',
      isRetryable: true,
    };
  }

  // Check for invalid file format
  if (errorMessage.includes('unsupported') || errorMessage.includes('invalid format') || errorMessage.includes('mime type')) {
    return {
      category: 'INVALID_FILE_FORMAT',
      message: 'The uploaded file format is not supported. Please upload a valid image file (JPEG, PNG, etc.).',
      isRetryable: false,
    };
  }

  // Check for content policy violations
  if (errorMessage.includes('content policy') || errorMessage.includes('safety')) {
    return {
      category: 'CONTENT_POLICY_ERROR',
      message: 'The image was rejected by Gemini content policies.',
      isRetryable: false,
    };
  }

  // Check for service unavailable
  if (errorMessage.includes('503') || errorMessage.includes('service unavailable')) {
    return {
      category: 'SERVICE_UNAVAILABLE',
      message: 'Gemini API service is temporarily unavailable. Please try again later.',
      isRetryable: true,
    };
  }

  // Default to generic error
  return {
    category: 'UNKNOWN_ERROR',
    message: 'An unexpected error occurred while processing the invoice.',
    isRetryable: true,
  };
}

/**
 * Validate that the response has expected structure
 */
function validateResponseStructure(response: any): { isValid: boolean; error?: string } {
  if (!response) {
    return { isValid: false, error: 'Response object is null or undefined' };
  }

  // Accept responses that expose text directly, via nested "response", or via candidates
  const hasText =
    typeof response.text === 'string' ||
    typeof response.text === 'function' ||
    typeof response?.response?.text === 'string' ||
    typeof response?.response?.text === 'function';

  const hasCandidates =
    Array.isArray(response.candidates) || Array.isArray(response?.response?.candidates);

  if (!hasText && !hasCandidates) {
    return {
      isValid: false,
      error: 'Response missing both "text" and "candidates" properties',
    };
  }

  return { isValid: true };
}

async function resolveTextValue(textValue: unknown): Promise<string | null> {
  if (!textValue) return null;

  if (typeof textValue === 'function') {
    const result = textValue();
    return typeof result === 'string' ? result : (await result)?.toString() ?? null;
  }

  if (typeof textValue === 'string') {
    return textValue;
  }

  return null;
}

async function extractResponseText(response: any): Promise<string | null> {
  // Try direct text helpers first
  const directText = await resolveTextValue(response?.text);
  if (directText?.trim()) return directText.trim();

  // Some library versions nest the response
  const nestedText = await resolveTextValue(response?.response?.text);
  if (nestedText?.trim()) return nestedText.trim();

  // Fallback: extract text from the first candidate parts
  const candidates = response?.candidates || response?.response?.candidates;
  if (Array.isArray(candidates) && candidates.length > 0) {
    for (const candidate of candidates) {
      const parts = candidate?.content?.parts;
      if (Array.isArray(parts)) {
        const textParts = parts
          .map((part: any) => part?.text)
          .filter((text: any) => typeof text === 'string')
          .join('')
          .trim();

        if (textParts) {
          return textParts;
        }
      }
    }
  }

  return null;
}

/**
 * POST /api/extract-invoice
 * Accepts multipart/form-data with 'image' field
 * Returns extracted invoice data as JSON
 */
app.post('/api/extract-invoice', upload.single('image'), async (req: Request, res: Response) => {
  const requestId = `req_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  
  console.log(`\n[${requestId}] === New Invoice Extraction Request ===`);
  console.log(`[${requestId}] Timestamp: ${new Date().toISOString()}`);

  try {
    // Check if API client is initialized
    if (!ai) {
      console.error(`[${requestId}] ❌ ERROR: Gemini AI client not initialized`);
      console.error(`[${requestId}]   Reason: GEMINI_API_KEY environment variable not set`);
      console.error(`[${requestId}]   Solution: Set GEMINI_API_KEY in your environment variables`);
      return res.status(500).json({ 
        error: 'Server misconfiguration',
        details: 'GEMINI_API_KEY not configured on server',
        category: 'CONFIGURATION_ERROR',
        requestId,
      });
    }

    // Check if file was uploaded
    if (!req.file) {
      console.warn(`[${requestId}] ⚠️  WARNING: No file uploaded`);
      return res.status(400).json({ 
        error: 'No file uploaded',
        details: 'Request must include a file with field name "image"',
        category: 'INVALID_REQUEST',
        requestId,
      });
    }

    const mimeType = req.file.mimetype;
    const fileSize = req.file.buffer.length;
    const fileSizeKB = (fileSize / 1024).toFixed(2);

    console.log(`[${requestId}] File received:`);
    console.log(`[${requestId}]   - MIME type: ${mimeType}`);
    console.log(`[${requestId}]   - Size: ${fileSizeKB} KB`);
    console.log(`[${requestId}]   - Original name: ${req.file.originalname || 'N/A'}`);

    // Validate MIME type - allow PDFs so invoices uploaded as documents still reach Gemini
    const validMimeTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp', 'application/pdf'];
    if (!validMimeTypes.includes(mimeType.toLowerCase())) {
      console.error(`[${requestId}] ❌ ERROR: Invalid MIME type`);
      console.error(`[${requestId}]   - Received: ${mimeType}`);
      console.error(`[${requestId}]   - Expected one of: ${validMimeTypes.join(', ')}`);
      return res.status(400).json({
        error: 'Invalid file type',
        details: `File type ${mimeType} is not supported. Please upload a JPEG, PNG, GIF, WebP image, or PDF document.`,
        category: 'INVALID_FILE_FORMAT',
        requestId,
      });
    }

    const base64 = req.file.buffer.toString('base64');
    const base64Length = base64.length;
    console.log(`[${requestId}]   - Base64 length: ${base64Length} characters`);
    
    const isPdf = mimeType.toLowerCase() === 'application/pdf';
    if (isPdf) {
      console.log(`[${requestId}]   - Detected PDF upload. Using enhanced PDF extraction instructions.`);
    }

    const imagePart = { inlineData: { mimeType, data: base64 } };
    // Enhanced prompt for PDFs with specific instructions
    const promptText = isPdf 
      ? "Extract the structured data from the following PDF document containing an auction house invoice. This is a PDF document - please read and extract all text content carefully, including header information (invoice number, date, supplier name, total amount, currency) and all line items with their descriptions, quantities, prices, and tax information."
      : USER_PROMPT;
    const textPart = { text: promptText };

    console.log(`[${requestId}] Calling Gemini API...`);
    console.log(`[${requestId}]   - Model: gemini-2.5-flash`);
    console.log(`[${requestId}]   - Response format: application/json`);
    console.log(`[${requestId}]   - System instruction length: ${SYSTEM_INSTRUCTION.length} characters`);
    if (isPdf) {
      console.log(`[${requestId}]   - Using PDF-specific extraction prompt`);
    }

    const apiCallStartTime = Date.now();

    let response: any;
    try {
      response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: [
          {
            role: 'user',
            parts: [textPart, imagePart],
          },
        ],
        config: {
          systemInstruction: SYSTEM_INSTRUCTION,
          responseMimeType: 'application/json',
          responseSchema: INVOICE_SCHEMA,
        },
      });
    } catch (apiError: any) {
      const apiCallDuration = Date.now() - apiCallStartTime;
      console.error(`[${requestId}] ❌ Gemini API call failed after ${apiCallDuration}ms`);
      console.error(`[${requestId}] Error type: ${apiError?.constructor?.name || 'Unknown'}`);
      console.error(`[${requestId}] Error message: ${apiError?.message || 'No message'}`);
      
      if (apiError?.stack) {
        console.error(`[${requestId}] Stack trace:`);
        console.error(apiError.stack);
      }
      
      if (apiError?.response) {
        console.error(`[${requestId}] API Response data:`, JSON.stringify(apiError.response, null, 2));
      }

      const errorInfo = categorizeError(apiError);
      console.error(`[${requestId}] Error category: ${errorInfo.category}`);
      console.error(`[${requestId}] Is retryable: ${errorInfo.isRetryable}`);

      return res.status(500).json({
        error: 'Gemini API call failed',
        details: errorInfo.message,
        category: errorInfo.category,
        technicalDetails: apiError?.message || String(apiError),
        isRetryable: errorInfo.isRetryable,
        requestId,
      });
    }

    const apiCallDuration = Date.now() - apiCallStartTime;
    console.log(`[${requestId}] ✓ Gemini API call completed in ${apiCallDuration}ms`);

    // Validate response structure
    const validation = validateResponseStructure(response);
    if (!validation.isValid) {
      console.error(`[${requestId}] ❌ ERROR: Invalid response structure from Gemini API`);
      console.error(`[${requestId}]   Validation error: ${validation.error}`);
      console.error(`[${requestId}]   Response object keys: ${response ? Object.keys(response).join(', ') : 'N/A'}`);
      console.error(`[${requestId}]   Full response:`, JSON.stringify(response, null, 2));

      return res.status(500).json({
        error: 'Invalid API response structure',
        details: validation.error,
        category: 'INVALID_RESPONSE_STRUCTURE',
        responseKeys: response ? Object.keys(response) : [],
        requestId,
      });
    }

    // Extract text from response
    const jsonString = await extractResponseText(response);
    
    if (!jsonString) {
      console.error(`[${requestId}] ❌ ERROR: Empty response text from Gemini API`);
      console.error(`[${requestId}]   Response has "text" property: ${response.hasOwnProperty('text')}`);
      console.error(`[${requestId}]   Text value: ${JSON.stringify((response as any).text)}`);

      if (response.response) {
        console.error(`[${requestId}]   Nested response keys: ${Object.keys(response.response)}`);
        console.error(`[${requestId}]   Nested text value: ${JSON.stringify((response as any).response?.text)}`);
      }
      
      if (response.candidates) {
        console.error(`[${requestId}]   Candidates array length: ${response.candidates.length}`);
        console.error(`[${requestId}]   Candidates:`, JSON.stringify(response.candidates, null, 2));
      }
      
      console.error(`[${requestId}]   Full response object:`, JSON.stringify(response, null, 2));

      return res.status(500).json({ 
        error: 'Empty response from Gemini API',
        details: 'The Gemini API returned a response but the text content was empty. This may indicate the model could not process the image or extract meaningful data.',
        category: 'EMPTY_RESPONSE',
        responseStructure: {
          hasText: response.hasOwnProperty('text'),
          hasCandidates: response.hasOwnProperty('candidates'),
          candidatesCount: response.candidates?.length || 0,
        },
        requestId,
      });
    }

    console.log(`[${requestId}] Response text received (length: ${jsonString.length} characters)`);
    console.log(`[${requestId}] First 200 characters: ${jsonString.substring(0, 200)}...`);

    // Parse JSON response
    let parsed: any;
    try {
      parsed = JSON.parse(jsonString);
      console.log(`[${requestId}] ✓ JSON parsing successful`);

      const invoicePayload = parsed?.InvoiceData && typeof parsed.InvoiceData === 'object'
        ? parsed.InvoiceData
        : parsed;

      const rootKeys = parsed && typeof parsed === 'object' ? Object.keys(parsed) : [];
      const invoiceDataKeys = invoicePayload && typeof invoicePayload === 'object'
        ? Object.keys(invoicePayload)
        : [];

      if (rootKeys.length === 0 || (parsed.InvoiceData && invoiceDataKeys.length === 0)) {
        console.error(`[${requestId}] ❌ ERROR: Gemini returned an empty JSON payload`);
        console.error(`[${requestId}]   Root keys: ${rootKeys.join(', ') || 'none'}`);
        console.error(`[${requestId}]   InvoiceData keys: ${invoiceDataKeys.join(', ') || 'none'}`);

        return res.status(500).json({
          error: 'Empty JSON from Gemini',
          details:
            'Gemini returned an empty JSON object. The response should contain populated invoice fields like in the example.',
          category: 'EMPTY_JSON',
          expectedExample: EXPECTED_JSON_EXAMPLE,
          requestId,
        });
      }

      // Log parsed data structure
      if (parsed) {
        console.log(`[${requestId}] Parsed data structure:`);
        console.log(`[${requestId}]   - InvoiceNumber: ${invoicePayload.InvoiceNumber || 'N/A'}`);
        console.log(`[${requestId}]   - SupplierName: ${invoicePayload.SupplierName || 'N/A'}`);
        console.log(`[${requestId}]   - TotalAmount: ${invoicePayload.TotalAmount || 'N/A'}`);
        console.log(`[${requestId}]   - Currency: ${invoicePayload.Currency || 'N/A'}`);
        console.log(`[${requestId}]   - LineItems count: ${invoicePayload.LineItems?.length || 0}`);
      }
    } catch (parseError: any) {
      console.error(`[${requestId}] ❌ ERROR: JSON parsing failed`);
      console.error(`[${requestId}]   Parse error: ${parseError.message}`);
      console.error(`[${requestId}]   Response text that failed to parse:`, jsonString);
      
      return res.status(500).json({
        error: 'Failed to parse JSON response',
        details: 'The Gemini API returned invalid JSON. This may indicate an error in the response format.',
        category: 'JSON_PARSE_ERROR',
        parseError: parseError.message,
        responseText: jsonString.substring(0, 500), // First 500 chars for debugging
        requestId,
      });
    }

    console.log(`[${requestId}] ✓ Invoice extraction successful`);
    console.log(`[${requestId}] === Request Complete ===\n`);

    return res.json(parsed);

  } catch (error: any) {
    console.error(`[${requestId}] ❌ UNEXPECTED ERROR in request handler`);
    console.error(`[${requestId}] Error type: ${error?.constructor?.name || 'Unknown'}`);
    console.error(`[${requestId}] Error message: ${error?.message || 'No message'}`);
    
    if (error?.stack) {
      console.error(`[${requestId}] Stack trace:`);
      console.error(error.stack);
    }

    const errorInfo = categorizeError(error);
    console.error(`[${requestId}] Error category: ${errorInfo.category}`);

    return res.status(500).json({ 
      error: 'Internal server error',
      details: errorInfo.message,
      category: errorInfo.category,
      technicalDetails: error?.message || String(error),
      requestId,
    });
  }
});

// Health check endpoint
app.get('/health', (_req: Request, res: Response) => {
  const health = {
    status: 'ok',
    timestamp: new Date().toISOString(),
    geminiApiConfigured: !!ai,
    environment: process.env.NODE_ENV || 'development',
  };
  
  console.log('Health check:', health);
  res.json(health);
});

export function startServer() {
  app.listen(PORT, () => {
    console.log(`\n🚀 Gemini proxy server listening on port ${PORT}`);
    console.log(`   Health check: http://localhost:${PORT}/health`);
    console.log(`   API endpoint: POST http://localhost:${PORT}/api/extract-invoice\n`);
  });
}

// Auto-start when run directly
import { fileURLToPath } from 'url';
import { dirname } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Check if this module is being run directly
if (import.meta.url === `file://${process.argv[1]}`) {
  startServer();
}

export default app;
