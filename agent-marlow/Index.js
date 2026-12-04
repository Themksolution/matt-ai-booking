import Fastify from "fastify";
import dotenv from "dotenv";
import WebSocket from "ws";
import fastifyWs from "@fastify/websocket";
import fastifyFormBody from "@fastify/formbody";
import twilio from "twilio";
import { twiml as generateTwiml } from "./twiml.js";
import OpenAI from "openai";
import fastifyStatic from "@fastify/static";
import { fileURLToPath } from "url";
import path from "path";
import { MongoClient } from "mongodb";
import {
  BUSINESS_GREETING,
  BUSINESS_NAME,
  FAQ_ENTRIES,
} from "./config/marlowFaq.js";
import {
  getFareharborApiConfig,
  getFareharborItems,
  getFareharborAvailability,
  getFareharborAvailabilityDetails,
  createFareharborBooking,
  validateFareharborBooking,
} from "./services/fareHarborClient.js";

dotenv.config();

const MONGODB_URI = process.env.MONGODB_URI;
const MONGODB_DB_NAME = process.env.MONGODB_DB_NAME || "matt_project";

if (!MONGODB_URI) {
  console.error("MONGODB_URI is not defined in .env");
  process.exit(1);
}

const {
  TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN,
  OPENAI_API_KEY,
  DOMAIN,
  LIVE_AGENT_NUMBER,
  TOKEN_FAREHARBOUR,
  OPENAI_REALTIME_MODEL,
  OPENAI_TRANSCRIPTION_MODEL,
  OPENAI_VOICE,
  PORT = 5100,
} = process.env;

const VOICE = OPENAI_VOICE || "marin";
const REALTIME_MODEL = OPENAI_REALTIME_MODEL?.trim();
if (!REALTIME_MODEL) {
  console.error("OPENAI_REALTIME_MODEL is not defined in .env");
  process.exit(1);
}
const TRANSCRIPTION_MODEL = OPENAI_TRANSCRIPTION_MODEL?.trim();
if (!TRANSCRIPTION_MODEL) {
  console.error("OPENAI_TRANSCRIPTION_MODEL is not defined in .env");
  process.exit(1);
}
const AUDIO_OUTPUT_SPEED = 1.0;
const VOICE_STYLE_INSTRUCTIONS =
  "Speak in a natural British English accent, like a friendly receptionist having a real conversation. Use warm, varied intonation and gently emphasise meaningful words where natural. Use light contractions and brief pauses, with a normal phone-call pace. Avoid a flat, robotic, exaggerated or theatrical delivery.";
const FAREHARBOUR_CALENDAR_URL =
  "https://fareharbor.com/integrations/ics/marlowboating/calendar/";
const FAREHARBOUR_TIME_ZONE =
  "Europe/London";
const APPOINTMENT_SLOT_LIMIT = 3;
const FAREHARBOUR_CACHE_TTL_MS = 30000;
const FAREHARBOR_ITEMS_CACHE_TTL_MS =
  30000;
const FAREHARBOR_AVAILABILITY_LOOKAHEAD_DAYS =
  35;
const FAREHARBOR_AVAILABILITY_RANGE_DAYS =
  7;

const mongoClient = new MongoClient(MONGODB_URI);

let mongoDb;
let callsCollection;
let fareharbourSlotsCache = {
  fetchedAt: 0,
  slots: [],
  pendingRequest: null,
};
let fareharborItemsCache = {
  fetchedAt: 0,
  items: [],
  pendingRequest: null,
};

const connectMongoDB = async () => {
  try {
    await mongoClient.connect();
    mongoDb = mongoClient.db(MONGODB_DB_NAME);
    callsCollection = mongoDb.collection("calls");
    console.log(`MongoDB connected to database: ${MONGODB_DB_NAME}`);
  } catch (err) {
    console.error("MongoDB connection failed:", err);
    process.exit(1);
  }
};

const openai = new OpenAI({
  apiKey: OPENAI_API_KEY,
});

const fastify = Fastify();

fastify.register(fastifyFormBody);
fastify.register(fastifyWs);

const twilioClient = twilio(
  TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN
);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

fastify.register(fastifyStatic, {
  root: path.join(__dirname, "public"),
  prefix: "/",
});

const callSessions = {};

const normalizeText = (value = "") =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const buildFareharbourCalendarUrl = () => {
  if (!TOKEN_FAREHARBOUR) {
    throw new Error(
      "TOKEN_FAREHARBOUR is not defined in .env"
    );
  }

  const url = new URL(
    FAREHARBOUR_CALENDAR_URL
  );
  url.searchParams.set(
    "token",
    TOKEN_FAREHARBOUR
  );
  return url.toString();
};

const unfoldIcsLines = (icsText = "") =>
  icsText
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .reduce((lines, line) => {
      if (/^[ \t]/.test(line) && lines.length) {
        lines[lines.length - 1] +=
          line.slice(1);
      } else {
        lines.push(line);
      }
      return lines;
    }, []);

const parseIcsParameters = (
  propertyPart = ""
) =>
  propertyPart
    .split(";")
    .slice(1)
    .reduce((params, parameter) => {
      const [key, ...valueParts] =
        parameter.split("=");
      if (key) {
        params[key.toUpperCase()] =
          valueParts
            .join("=")
            .replace(/^"|"$/g, "");
      }
      return params;
    }, {});

const getTimeZoneOffsetMs = (
  date,
  timeZone
) => {
  const parts =
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      timeZoneName: "shortOffset",
    }).formatToParts(date);

  const timeZoneName =
    parts.find(
      (part) =>
        part.type === "timeZoneName"
    )?.value || "GMT";

  const match = timeZoneName.match(
    /^GMT(?:(?<sign>[+-])(?<hours>\d{1,2})(?::(?<minutes>\d{2}))?)?$/
  );

  if (!match?.groups?.sign) {
    return 0;
  }

  const sign =
    match.groups.sign === "-" ? -1 : 1;
  const hours = Number(
    match.groups.hours || 0
  );
  const minutes = Number(
    match.groups.minutes || 0
  );

  return (
    sign *
    (hours * 60 + minutes) *
    60 *
    1000
  );
};

const zonedDateToUtc = (
  year,
  month,
  day,
  hour,
  minute,
  second,
  timeZone
) => {
  const utcDate = new Date(
    Date.UTC(
      year,
      month - 1,
      day,
      hour,
      minute,
      second
    )
  );
  const offsetMs =
    getTimeZoneOffsetMs(
      utcDate,
      timeZone
    );

  return new Date(
    utcDate.getTime() - offsetMs
  );
};

const parseIcsDate = (
  value = "",
  parameters = {}
) => {
  const cleanValue = value.trim();
  const dateMatch = cleanValue.match(
    /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/
  );

  if (!dateMatch) {
    return null;
  }

  const [
    ,
    year,
    month,
    day,
    hour = "00",
    minute = "00",
    second = "00",
    utcMarker,
  ] = dateMatch;

  if (utcMarker) {
    return new Date(
      Date.UTC(
        Number(year),
        Number(month) - 1,
        Number(day),
        Number(hour),
        Number(minute),
        Number(second)
      )
    );
  }

  return zonedDateToUtc(
    Number(year),
    Number(month),
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
    parameters.TZID ||
      FAREHARBOUR_TIME_ZONE
  );
};

const getSlotDateKey = (date) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: FAREHARBOUR_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);

const getSlotTimeKey = (date) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: FAREHARBOUR_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);

const formatAppointmentSlot = (
  slot
) => {
  const dateText =
    new Intl.DateTimeFormat("en-GB", {
      timeZone: FAREHARBOUR_TIME_ZONE,
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
    }).format(slot.start);

  const startTime =
    new Intl.DateTimeFormat("en-GB", {
      timeZone: FAREHARBOUR_TIME_ZONE,
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    }).format(slot.start);

  const endTime = slot.end
    ? new Intl.DateTimeFormat("en-GB", {
        timeZone:
          FAREHARBOUR_TIME_ZONE,
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      }).format(slot.end)
    : null;

  return `${dateText} at ${startTime}${endTime ? ` to ${endTime}` : ""}`;
};

const addDaysToDateKey = (
  dateKey,
  days
) => {
  const date = new Date(
    `${dateKey}T00:00:00Z`
  );
  date.setUTCDate(
    date.getUTCDate() + days
  );
  return date
    .toISOString()
    .slice(0, 10);
};

const listFareharborServices = (
  items = []
) =>
  items
    .map((item) => item.name)
    .filter(Boolean)
    .join("; ");

const isFareharborApiFallbackError = (
  error
) =>
  [
    "FAREHARBOR_CONFIG_MISSING",
    "FAREHARBOR_API_REQUEST_FAILED",
    "FAREHARBOR_API_TIMEOUT",
  ].includes(error?.code);

const fetchFareharborItemsCached =
  async () => {
    const now = Date.now();

    if (
      fareharborItemsCache.fetchedAt &&
      now -
        fareharborItemsCache.fetchedAt <
        FAREHARBOR_ITEMS_CACHE_TTL_MS
    ) {
      return fareharborItemsCache.items;
    }

    if (fareharborItemsCache.pendingRequest) {
      return fareharborItemsCache.pendingRequest;
    }

    fareharborItemsCache.pendingRequest =
      (async () => {
        const items =
          await getFareharborItems();

        fareharborItemsCache = {
          fetchedAt: Date.now(),
          items,
          pendingRequest: null,
        };

        return items;
      })();

    try {
      return await fareharborItemsCache.pendingRequest;
    } catch (error) {
      fareharborItemsCache.pendingRequest =
        null;
      throw error;
    }
  };

const resolveFareharborItemSelection =
  async (parsed, context) => {
    const items =
      await fetchFareharborItemsCached();
    const normalizedRequest =
      normalizeText(parsed.request || "");
    const matchedItems =
      normalizedRequest
        ? items.filter((item) => {
            const normalizedItemName =
              normalizeText(
                item.name || ""
              );
            return (
              normalizedItemName &&
              normalizedRequest.includes(
                normalizedItemName
              )
            );
          })
        : [];

    if (matchedItems.length === 1) {
      return {
        status: "selected",
        item: matchedItems[0],
        items,
      };
    }

    if (matchedItems.length > 1) {
      return {
        status: "ambiguous",
        items: matchedItems,
      };
    }

    if (context.selectedFareharborItem) {
      const selectedItem = items.find(
        (item) =>
          String(item.id) ===
          String(
            context
              .selectedFareharborItem?.id
          )
      );

      if (selectedItem) {
        return {
          status: "selected",
          item: selectedItem,
          items,
        };
      }
    }

    return {
      status: "service_selection_required",
      items,
    };
  };

const buildFareharborAvailabilityRanges =
  (parsed = {}) => {
    if (parsed.preferred_date) {
      return [
        {
          startDate:
            parsed.preferred_date,
          endDate:
            parsed.preferred_date,
        },
      ];
    }

    const todayDateKey =
      getSlotDateKey(new Date());
    const ranges = [];

    for (
      let offset = 0;
      offset <
      FAREHARBOR_AVAILABILITY_LOOKAHEAD_DAYS;
      offset +=
        FAREHARBOR_AVAILABILITY_RANGE_DAYS
    ) {
      const startDate =
        addDaysToDateKey(
          todayDateKey,
          offset
        );
      const endOffset = Math.min(
        offset +
          FAREHARBOR_AVAILABILITY_RANGE_DAYS -
          1,
        FAREHARBOR_AVAILABILITY_LOOKAHEAD_DAYS -
          1
      );

      ranges.push({
        startDate,
        endDate: addDaysToDateKey(
          todayDateKey,
          endOffset
        ),
      });
    }

    return ranges;
  };

const adaptFareharborAvailabilityToSlot =
  (
    availability,
    selectedItem
  ) => {
    const start = availability.start
      ? new Date(availability.start)
      : null;
    const end = availability.end
      ? new Date(availability.end)
      : null;

    if (
      !start ||
      Number.isNaN(start.getTime())
    ) {
      return null;
    }

    return {
      uid: String(
        availability.availabilityId || ""
      ),
      title: selectedItem.name || "",
      start,
      end,
      dateKey: getSlotDateKey(start),
      timeKey: getSlotTimeKey(start),
      fareharborItemId:
        selectedItem.id,
      fareharborAvailabilityId:
        availability.availabilityId ??
        null,
      customerTypeRates:
        availability.customerTypeRates ||
        [],
      capacity:
        availability.capacity ?? null,
      minimumPartySize:
        availability.minimumPartySize ??
        null,
      maximumPartySize:
        availability.maximumPartySize ??
        null,
      onlineBookingStatus:
        availability.onlineBookingStatus ||
        null,
    };
  };

const fetchFareharborApiSlotsForItem =
  async (selectedItem, parsed) => {
    const ranges =
      buildFareharborAvailabilityRanges(
        parsed
      );
    let allSlots = [];

    for (const range of ranges) {
      const availabilities =
        await getFareharborAvailability({
          itemId: selectedItem.id,
          startDate:
            range.startDate,
          endDate: range.endDate,
        });

      const slots =
        availabilities
          .map((availability) =>
            adaptFareharborAvailabilityToSlot(
              availability,
              selectedItem
            )
          )
          .filter(Boolean);

      allSlots = allSlots
        .concat(slots)
        .filter(
          (slot) =>
            slot.start > new Date()
        )
        .sort(
          (a, b) => a.start - b.start
        );

      if (
        filterSlotsByPreference(
          allSlots,
          parsed
        ).length >=
        APPOINTMENT_SLOT_LIMIT
      ) {
        break;
      }
    }

    return allSlots;
  };

const fetchAppointmentSlotsWithFallback =
  async (parsed, context) => {
    try {
      const config =
        getFareharborApiConfig();

      if (config.missingEnvVars.length) {
        const error = new Error(
          `Missing FareHarbor API environment variables: ${config.missingEnvVars.join(
            ", "
          )}`
        );
        error.code =
          "FAREHARBOR_CONFIG_MISSING";
        throw error;
      }

      const itemResolution =
        await resolveFareharborItemSelection(
          parsed,
          context
        );

      if (
        itemResolution.status !==
        "selected"
      ) {
        return itemResolution;
      }

      context.selectedFareharborItem =
        itemResolution.item;

      return {
        status: "selected",
        source: "fareharbor_api",
        item: itemResolution.item,
        slots:
          await fetchFareharborApiSlotsForItem(
            itemResolution.item,
            parsed
          ),
      };
    } catch (error) {
      if (
        !isFareharborApiFallbackError(
          error
        )
      ) {
        throw error;
      }

      console.warn(
        "Falling back to FareHarbor ICS availability:",
        error.message
      );

      return {
        status: "fallback",
        source: "ics",
        slots:
          await fetchFareharbourSlots(),
      };
    }
  };

const createEmptyBookingState =
  () => ({
    status: "none",
    customerDetails: {},
    validationResult: null,
    requirements: null,
    validatedCustomerDetails:
      null,
    bookingId: null,
    bookingUuid: null,
    confirmationUrl: null,
    confirmedBooking: null,
  });

const cloneBookingDetails = (
  details = {}
) =>
  JSON.parse(
    JSON.stringify(details || {})
  );

const buildBookingDetailSeed = (
  context
) => {
  const customerDetails = {
    contact: {},
  };

  if (context.FROM_NUMBER) {
    customerDetails.phone =
      context.FROM_NUMBER;
    customerDetails.contact.phone =
      context.FROM_NUMBER;
  }

  return customerDetails;
};

const buildBookingFieldId = (
  prefix,
  value
) => `${prefix}_${value}`;

const buildRequiredFieldDescriptor =
  ({
    id,
    type,
    label,
    customFieldId = null,
    customerTypeRateId = null,
    customerTypeName = "",
  }) => ({
    id,
    type,
    label,
    customFieldId,
    customerTypeRateId,
    customerTypeName,
  });

const buildBookingRequirements =
  (
    slot,
    availabilityDetails
  ) => {
    const customerTypes =
      availabilityDetails
        ?.customerTypeRates?.length
        ? availabilityDetails.customerTypeRates
        : [];
    const bookingCustomFields =
      (
        availabilityDetails?.bookingCustomFieldInstances ||
        []
      ).filter(
        (field) => field.isRequired
      );
    const requiredFields = [
      buildRequiredFieldDescriptor({
        id: "name",
        type: "contact",
        label: "full name",
      }),
      buildRequiredFieldDescriptor({
        id: "phone",
        type: "contact",
        label: "phone number",
      }),
      buildRequiredFieldDescriptor({
        id:
          customerTypes.length > 1
            ? "customerSelections"
            : "guestCount",
        type:
          customerTypes.length > 1
            ? "customerSelections"
            : "guestCount",
        label:
          customerTypes.length > 1
            ? "guest numbers for each customer type"
            : "number of guests",
      }),
    ];

    for (const field of bookingCustomFields) {
      requiredFields.push(
        buildRequiredFieldDescriptor({
          id: buildBookingFieldId(
            "booking_custom_field",
            field.customFieldId
          ),
          type: "bookingCustomField",
          label: field.name,
          customFieldId:
            field.customFieldId,
        })
      );
    }

    for (const customerType of customerTypes) {
      for (const field of customerType.customFieldInstances.filter(
        (instance) =>
          instance.isRequired
      )) {
        requiredFields.push(
          buildRequiredFieldDescriptor({
            id: buildBookingFieldId(
              `customer_custom_field_${customerType.id}`,
              field.customFieldId
            ),
            type: "customerCustomField",
            label: field.name,
            customFieldId:
              field.customFieldId,
            customerTypeRateId:
              customerType.id,
            customerTypeName:
              customerType.name,
          })
        );
      }
    }

    return {
      availabilityId:
        slot.fareharborAvailabilityId ||
        availabilityDetails
          ?.availabilityId ||
        null,
      itemId:
        slot.fareharborItemId ||
        availabilityDetails?.itemId ||
        null,
      minimumPartySize:
        availabilityDetails
          ?.minimumPartySize ??
        slot.minimumPartySize ??
        null,
      maximumPartySize:
        availabilityDetails
          ?.maximumPartySize ??
        slot.maximumPartySize ??
        null,
      onlineBookingStatus:
        availabilityDetails
          ?.onlineBookingStatus ||
        slot.onlineBookingStatus ||
        null,
      requiredFields,
      customerTypes,
      bookingCustomFields,
    };
  };

const bookingCountWords = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

const parseCountValue = (
  value = ""
) => {
  if (/^\d+$/.test(value)) {
    return Number(value);
  }

  return (
    bookingCountWords[
      value.toLowerCase()
    ] || null
  );
};

const escapeRegex = (
  value = ""
) =>
  value.replace(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&"
  );

const extractEmailFromRequest = (
  request = ""
) => {
  const match = request.match(
    /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i
  );
  return match
    ? match[0].toLowerCase()
    : "";
};

const normalizePhoneValue = (
  value = ""
) => {
  const trimmed = value.trim();
  const hasPlus =
    trimmed.startsWith("+");
  const digitsOnly =
    trimmed.replace(/\D/g, "");

  if (digitsOnly.length < 7) {
    return "";
  }

  return hasPlus
    ? `+${digitsOnly}`
    : digitsOnly;
};

const extractPhoneFromRequest = (
  request = ""
) => {
  const match = request.match(
    /(?:\+\d[\d\s().-]{6,}\d|\b\d[\d\s().-]{6,}\d\b)/
  );

  return match
    ? normalizePhoneValue(match[0])
    : "";
};

const extractNameFromRequest = (
  request = ""
) => {
  const match = request.match(
    /\b(?:my name is|i am|i'm|this is)\s+([A-Za-z][A-Za-z' -]{1,80})/i
  );

  return match?.[1]?.trim() || "";
};

const extractGuestCountFromRequest =
  (request = "") => {
    const normalized =
      normalizeText(request);
    const countPattern =
      "(\\d+|one|two|three|four|five|six|seven|eight|nine|ten)";
    const patterns = [
      new RegExp(
        `\\bparty of\\s+${countPattern}\\b`
      ),
      new RegExp(
        `\\b${countPattern}\\s+(?:guests|guest|people|person|adults|adult|children|child)\\b`
      ),
      new RegExp(
        `\\bfor\\s+${countPattern}\\b`
      ),
    ];

    for (const pattern of patterns) {
      const match =
        normalized.match(pattern);

      if (match?.[1]) {
        return parseCountValue(
          match[1]
        );
      }
    }

    return null;
  };

const mergeCustomerSelections = (
  existingSelections = [],
  nextSelections = []
) => {
  const mergedSelections = new Map();

  for (const selection of [
    ...existingSelections,
    ...nextSelections,
  ]) {
    if (
      !selection?.customerTypeRateId
    ) {
      continue;
    }

    mergedSelections.set(
      String(
        selection.customerTypeRateId
      ),
      selection
    );
  }

  return Array.from(
    mergedSelections.values()
  );
};

const extractCustomerSelectionsFromRequest =
  (
    request = "",
    customerTypes = []
  ) => {
    const normalized =
      normalizeText(request);
    const selections = [];

    for (const customerType of customerTypes) {
      const names = [
        customerType.name,
        customerType.singular,
        customerType.plural,
      ]
        .map((name) =>
          normalizeText(name)
        )
        .filter(Boolean);

      for (const name of names) {
        const match = normalized.match(
          new RegExp(
            `\\b(\\d+|one|two|three|four|five|six|seven|eight|nine|ten)\\s+${escapeRegex(
              name
            )}\\b`
          )
        );

        if (match?.[1]) {
          selections.push({
            customerTypeRateId:
              customerType.id,
            customerTypeName:
              customerType.name,
            quantity:
              parseCountValue(
                match[1]
              ) || 0,
          });
          break;
        }
      }
    }

    return selections.filter(
      (selection) =>
        selection.quantity > 0
    );
  };

const getMissingBookingFields =
  (
    requirements,
    customerDetails
  ) => {
    if (!requirements) {
      return [];
    }

    return requirements.requiredFields.filter(
      (field) => {
        if (field.id === "name") {
          return !customerDetails.name;
        }

        if (field.id === "phone") {
          return !customerDetails.phone;
        }

        if (field.id === "email") {
          return !customerDetails.email;
        }

        if (field.id === "guestCount") {
          return !Number(
            customerDetails.guestCount
          );
        }

        if (
          field.id ===
          "customerSelections"
        ) {
          return !(
            Array.isArray(
              customerDetails.customerSelections
            ) &&
            customerDetails.customerSelections
              .some(
                (selection) =>
                  Number(
                    selection.quantity
                  ) > 0
              )
          );
        }

        if (
          field.type ===
          "bookingCustomField"
        ) {
          return !(
            Array.isArray(
              customerDetails.bookingCustomFieldValues
            ) &&
            customerDetails.bookingCustomFieldValues.some(
              (value) =>
                String(
                  value.custom_field
                ) ===
                String(
                  field.customFieldId
                )
            )
          );
        }

        if (
          field.type ===
          "customerCustomField"
        ) {
          return !(
            Array.isArray(
              customerDetails.customerCustomFieldValues
            ) &&
            customerDetails.customerCustomFieldValues.some(
              (value) =>
                String(
                  value.customerTypeRateId
                ) ===
                  String(
                    field.customerTypeRateId
                  ) &&
                String(
                  value.custom_field
                ) ===
                  String(
                    field.customFieldId
                  )
            )
          );
        }

        return false;
      }
    );
  };

const describeBookingField = (
  field
) => {
  if (field.id === "name") {
    return "full name";
  }

  if (field.id === "phone") {
    return "phone number";
  }

  if (field.id === "email") {
    return "email address";
  }

  if (field.id === "guestCount") {
    return "number of guests";
  }

  if (
    field.id ===
    "customerSelections"
  ) {
    return "guest numbers for each customer type";
  }

  if (
    field.type ===
    "bookingCustomField"
  ) {
    return field.label;
  }

  if (
    field.type ===
    "customerCustomField"
  ) {
    return `${field.label} for ${field.customerTypeName}`;
  }

  return field.label;
};

const buildBookingPrompt = (
  missingFields = []
) => {
  const fieldLabels =
    missingFields
      .slice(0, 3)
      .map(describeBookingField);

  if (!fieldLabels.length) {
    return "";
  }

  if (fieldLabels.length === 1) {
    return fieldLabels[0];
  }

  if (fieldLabels.length === 2) {
    return `${fieldLabels[0]} and ${fieldLabels[1]}`;
  }

  return `${fieldLabels
    .slice(0, -1)
    .join(", ")}, and ${
    fieldLabels[
      fieldLabels.length - 1
    ]
  }`;
};

const buildSelectedSlotForBooking =
  async (slot, context) => {
    if (
      !slot?.fareharborAvailabilityId ||
      !slot?.fareharborItemId
    ) {
      context.booking = {
        status: "failed",
        customerDetails:
          buildBookingDetailSeed(
            context
          ),
        validationResult: {
          valid: false,
          reason:
            "fareharbor_identifiers_missing",
        },
        requirements: null,
      };

      return slot;
    }

    try {
      const availabilityDetails =
        await getFareharborAvailabilityDetails({
          availabilityId:
            slot.fareharborAvailabilityId,
        });
      const enrichedSlot = {
        ...slot,
        fareharborItemId:
          availabilityDetails.itemId ||
          slot.fareharborItemId,
        fareharborAvailabilityId:
          availabilityDetails.availabilityId ||
          slot.fareharborAvailabilityId,
        customerTypeRates:
          availabilityDetails.customerTypeRates,
        capacity:
          availabilityDetails.capacity,
        minimumPartySize:
          availabilityDetails.minimumPartySize,
        maximumPartySize:
          availabilityDetails.maximumPartySize,
        onlineBookingStatus:
          availabilityDetails.onlineBookingStatus,
        bookingCustomFieldInstances:
          availabilityDetails.bookingCustomFieldInstances,
      };
      const previousDetails =
        context.booking
          ?.customerDetails || {};
      const seededDetails =
        buildBookingDetailSeed(
          context
        );
      const existingDetails = {
        ...seededDetails,
        ...(context.preBooking?.details || {}),
        ...previousDetails,
        name:
          previousDetails.name || context.preBooking?.details?.name || "",
        email:
          previousDetails.email || context.preBooking?.details?.email || "",
        phone:
          previousDetails.phone ||
          context.preBooking?.details?.phone ||
          seededDetails.phone ||
          "",
        guestCount:
          previousDetails.guestCount ??
          context.preBooking?.details?.guestCount ??
          null,
        contact: {
          ...seededDetails.contact,
          name:
            previousDetails.name || context.preBooking?.details?.name || "",
          email:
            previousDetails.email || context.preBooking?.details?.email || "",
          phone:
            previousDetails.phone ||
            context.preBooking?.details?.phone ||
            seededDetails.phone ||
            "",
        },
      };
      if (availabilityDetails.customerTypeRates?.length === 1 && existingDetails.guestCount) {
        existingDetails.customerSelections = [{
          customerTypeRateId: availabilityDetails.customerTypeRates[0].id,
          customerTypeName: availabilityDetails.customerTypeRates[0].name,
          quantity: existingDetails.guestCount,
        }];
      }
      const requirements =
        buildBookingRequirements(
          enrichedSlot,
          availabilityDetails
        );
      const missingFields =
        getMissingBookingFields(
          requirements,
          existingDetails
        );

      context.booking = {
        status: missingFields.length
          ? "collecting_details"
          : "ready_for_validation",
        customerDetails:
          existingDetails,
        validationResult: null,
        requirements: {
          ...requirements,
          missingFields,
        },
      };

      return enrichedSlot;
    } catch (error) {
      console.warn(
        "Unable to load FareHarbor booking requirements:",
        error.message
      );

      context.booking = {
        status: "failed",
        customerDetails:
          buildBookingDetailSeed(
            context
          ),
        validationResult: {
          valid: false,
          reason:
            "fareharbor_booking_prep_unavailable",
          message: error.message,
        },
        requirements: null,
      };

      return slot;
    }
  };

const updateCollectedBookingDetails =
  (parsed, context) => {
    if (!context.booking?.requirements) {
      return null;
    }

    const request =
      parsed.request || "";
    const customerDetails = {
      ...buildBookingDetailSeed(
        context
      ),
      ...(context.booking
        .customerDetails || {}),
      contact: {
        ...buildBookingDetailSeed(
          context
        ).contact,
        ...(context.booking
          .customerDetails?.contact || {}),
      },
    };
    const name =
      extractNameFromRequest(request);
    const email =
      extractEmailFromRequest(request);
    const phone =
      extractPhoneFromRequest(request);
    const guestCount =
      extractGuestCountFromRequest(
        request
      );
    const customerSelections =
      extractCustomerSelectionsFromRequest(
        request,
        context.booking.requirements
          .customerTypes || []
      );

    if (name) {
      customerDetails.name = name;
      customerDetails.contact.name =
        name;
    }

    if (email) {
      customerDetails.email = email;
      customerDetails.contact.email =
        email;
    }

    if (phone) {
      customerDetails.phone = phone;
      customerDetails.contact.phone =
        phone;
    }

    if (guestCount) {
      customerDetails.guestCount =
        guestCount;
    }

    if (customerSelections.length) {
      customerDetails.customerSelections =
        mergeCustomerSelections(
          customerDetails.customerSelections ||
            [],
          customerSelections
        );
    } else if (
      guestCount &&
      context.booking.requirements
        .customerTypes?.length === 1
    ) {
      customerDetails.customerSelections =
        [
          {
            customerTypeRateId:
              context.booking.requirements
                .customerTypes[0].id,
            customerTypeName:
              context.booking.requirements
                .customerTypes[0].name,
            quantity: guestCount,
          },
        ];
    }

    context.booking = {
      ...context.booking,
      customerDetails,
    };
    updateCollectedCustomFieldValues(
      request,
      context
    );
    const finalizedCustomerDetails =
      context.booking.customerDetails;

    const missingFields =
      getMissingBookingFields(
        context.booking.requirements,
        finalizedCustomerDetails
      );

    context.booking = {
      ...context.booking,
      status: missingFields.length
        ? "collecting_details"
        : "ready_for_validation",
      customerDetails:
        finalizedCustomerDetails,
      requirements: {
        ...context.booking
          .requirements,
        missingFields,
      },
    };

    return context.booking;
  };

const buildSelectedSlotResponse =
  (slot, context) => {
    const missingFields =
      context.booking?.requirements
        ?.missingFields || [];

    if (
      context.booking?.status ===
        "collecting_details" &&
      missingFields.length
    ) {
      return {
        output: {
          status: "selected",
          slot,
          booking:
            context.booking.requirements,
        },
        responseInstruction:
          `Tell the caller you have selected ${slot.detail} for them. Then ask for their ${buildBookingPrompt(missingFields)}. Do not say the appointment is confirmed or booked, and do not add a generic closing phrase.`,
        skipFollowUp: false,
      };
    }

    if (
      context.booking?.status ===
      "ready_for_validation"
    ) {
      return {
        output: {
          status: "selected",
          slot,
          booking:
            context.booking.requirements,
        },
        responseInstruction:
          `Tell the caller you have selected ${slot.detail} for them and that you now have the details needed for the booking request. Do not say the appointment is confirmed or booked, and do not add a generic closing phrase.`,
        skipFollowUp: false,
      };
    }

    return {
      output: {
        status: "selected",
        slot,
      },
      responseInstruction:
        `Tell the caller you have selected ${slot.detail} for them. Use one warm sentence. Do not say the appointment is confirmed or booked, and do not add a generic closing phrase.`,
      skipFollowUp: false,
    };
  };

const mapValidationHintsToFields = (
  context,
  fieldHints = []
) => {
  const requiredFields =
    context.booking?.requirements
      ?.requiredFields || [];
  const fieldMap = new Map(
    requiredFields.map((field) => [
      field.id,
      field,
    ])
  );
  const matchedFields = [];

  for (const hint of fieldHints) {
    if (fieldMap.has(hint)) {
      matchedFields.push(
        fieldMap.get(hint)
      );
      continue;
    }

    if (hint === "customField") {
      matchedFields.push(
        ...requiredFields.filter(
          (field) =>
            field.type ===
              "bookingCustomField" ||
            field.type ===
              "customerCustomField"
        )
      );
      continue;
    }

    if (
      hint ===
      "missing_required_information"
    ) {
      matchedFields.push(
        ...requiredFields
      );
    }
  }

  const uniqueFields = new Map();

  for (const field of matchedFields) {
    uniqueFields.set(field.id, field);
  }

  return Array.from(
    uniqueFields.values()
  );
};

const clearInvalidBookingFields = (
  customerDetails,
  fields = []
) => {
  const nextDetails = {
    ...customerDetails,
    contact: {
      ...(customerDetails.contact || {}),
    },
  };

  for (const field of fields) {
    if (field.id === "name") {
      nextDetails.name = "";
      nextDetails.contact.name = "";
    }

    if (field.id === "phone") {
      nextDetails.phone = "";
      nextDetails.contact.phone =
        "";
    }

    if (field.id === "email") {
      nextDetails.email = "";
      nextDetails.contact.email =
        "";
    }

    if (field.id === "guestCount") {
      nextDetails.guestCount = null;
      nextDetails.customerSelections =
        [];
    }

    if (
      field.id ===
      "customerSelections"
    ) {
      nextDetails.customerSelections =
        [];
      nextDetails.guestCount = null;
    }

    if (
      field.type ===
      "bookingCustomField"
    ) {
      nextDetails.bookingCustomFieldValues =
        (
          nextDetails.bookingCustomFieldValues ||
          []
        ).filter(
          (value) =>
            String(
              value.custom_field
            ) !==
            String(
              field.customFieldId
            )
        );
    }

    if (
      field.type ===
      "customerCustomField"
    ) {
      nextDetails.customerCustomFieldValues =
        (
          nextDetails.customerCustomFieldValues ||
          []
        ).filter(
          (value) =>
            !(
              String(
                value.customerTypeRateId
              ) ===
                String(
                  field.customerTypeRateId
                ) &&
              String(
                value.custom_field
              ) ===
                String(
                  field.customFieldId
                )
            )
        );
    }
  }

  return nextDetails;
};

const normalizeCustomFieldInputValue =
  (field, request = "") => {
    const trimmedRequest =
      request.trim();

    if (!trimmedRequest) {
      return null;
    }

    if (field.type === "yes-no") {
      if (
        /\b(yes|yeah|yep|true)\b/i.test(
          trimmedRequest
        )
      ) {
        return "true";
      }

      if (
        /\b(no|nope|false)\b/i.test(
          trimmedRequest
        )
      ) {
        return "false";
      }

      return null;
    }

    if (
      field.type ===
      "extended-option"
    ) {
      const matchingOption =
        (field.extendedOptions || []).find(
          (option) =>
            normalizeText(
              trimmedRequest
            ).includes(
              normalizeText(
                option.name || ""
              )
            )
        );

      return matchingOption
        ? String(matchingOption.id)
        : null;
    }

    if (field.type === "count") {
      const count =
        extractGuestCountFromRequest(
          trimmedRequest
        );
      return count
        ? String(count)
        : null;
    }

    return trimmedRequest;
  };

const updateCollectedCustomFieldValues =
  (request, context) => {
    const requirements =
      context.booking?.requirements;

    if (!requirements) {
      return;
    }

    const candidateFields =
      requirements.requiredFields.filter(
        (field) =>
          field.type ===
            "bookingCustomField" ||
          field.type ===
            "customerCustomField"
      );
    const customerDetails = {
      ...context.booking
        .customerDetails,
    };

    for (const requiredField of candidateFields) {
      const bookingField =
        requiredField.type ===
        "bookingCustomField"
          ? requirements.bookingCustomFields.find(
              (field) =>
                String(
                  field.customFieldId
                ) ===
                String(
                  requiredField.customFieldId
                )
            )
          : requirements.customerTypes
              .find(
                (customerType) =>
                  String(
                    customerType.id
                  ) ===
                  String(
                    requiredField.customerTypeRateId
                  )
              )
              ?.customFieldInstances.find(
                (field) =>
                  String(
                    field.customFieldId
                  ) ===
                  String(
                    requiredField.customFieldId
                  )
              );

      if (!bookingField) {
        continue;
      }

      const parsedValue =
        normalizeCustomFieldInputValue(
          bookingField,
          request
        );

      if (parsedValue === null) {
        continue;
      }

      if (
        requiredField.type ===
        "bookingCustomField"
      ) {
        const values = (
          customerDetails.bookingCustomFieldValues ||
          []
        ).filter(
          (value) =>
            String(
              value.custom_field
            ) !==
            String(
              requiredField.customFieldId
            )
        );

        values.push({
          custom_field:
            requiredField.customFieldId,
          value: parsedValue,
        });
        customerDetails.bookingCustomFieldValues =
          values;
      }

      if (
        requiredField.type ===
        "customerCustomField"
      ) {
        const values = (
          customerDetails.customerCustomFieldValues ||
          []
        ).filter(
          (value) =>
            !(
              String(
                value.customerTypeRateId
              ) ===
                String(
                  requiredField.customerTypeRateId
                ) &&
              String(
                value.custom_field
              ) ===
                String(
                  requiredField.customFieldId
                )
            )
        );

        values.push({
          customerTypeRateId:
            requiredField.customerTypeRateId,
          custom_field:
            requiredField.customFieldId,
          value: parsedValue,
        });
        customerDetails.customerCustomFieldValues =
          values;
      }
    }

    context.booking.customerDetails =
      customerDetails;
  };

const formatFareharborMoney = (
  amount,
  currency = "GBP"
) => {
  if (
    amount === null ||
    amount === undefined
  ) {
    return "";
  }

  try {
    return new Intl.NumberFormat(
      "en-GB",
      {
        style: "currency",
        currency,
      }
    ).format(Number(amount) / 100);
  } catch {
    return `${Number(amount) / 100}`;
  }
};

const buildGuestSummary = (
  customerDetails = {}
) => {
  if (
    Array.isArray(
      customerDetails.customerSelections
    ) &&
    customerDetails.customerSelections.length
  ) {
    const totalGuests =
      customerDetails.customerSelections.reduce(
        (sum, selection) =>
          sum +
          Number(
            selection.quantity || 0
          ),
        0
      );

    if (totalGuests > 0) {
      return `${totalGuests} ${totalGuests === 1 ? "person" : "people"}`;
    }
  }

  if (
    Number(
      customerDetails.guestCount
    ) > 0
  ) {
    const guestCount = Number(
      customerDetails.guestCount
    );
    return `${guestCount} ${guestCount === 1 ? "person" : "people"}`;
  }

  return "";
};

const buildValidatedBookingSummary =
  (context) => {
    const slot =
      context.selectedAppointmentSlot;
    const customerDetails =
      context.booking
        ?.customerDetails || {};
    const validationResult =
      context.booking
        ?.validationResult || {};
    const serviceName =
      context.selectedFareharborItem
        ?.name ||
      slot?.title ||
      "the booking";
    const guestSummary =
      buildGuestSummary(
        customerDetails
      );
    const parts = [
      `You're booking ${serviceName} for ${slot.detail}`,
    ];

    if (guestSummary) {
      parts.push(
        `for ${guestSummary}`
      );
    }

    if (customerDetails.name) {
      parts.push(
        `under ${customerDetails.name}`
      );
    }

    let summary = parts.join(" ");

    if (customerDetails.email) {
      summary += `. The email is ${customerDetails.email}`;
    }

    const currency =
      context.selectedFareharborItem?.raw
        ?.company?.currency?.toUpperCase?.() ||
      "GBP";
    const totalText =
      formatFareharborMoney(
        validationResult.price?.total,
        currency
      );

    if (totalText) {
      summary += `. The total is ${totalText}`;
    }

    summary +=
      ". Ask whether they would like you to confirm this booking. Do not say it is confirmed or booked yet.";

    return summary;
  };

const isExplicitBookingConfirmation =
  (parsed = {}) => {
    if (
      parsed.intent ===
      "confirm_booking"
    ) {
      return true;
    }

    const request = normalizeText(
      parsed.request || ""
    );

    if (!request) {
      return false;
    }

    if (
      /\b(no|not yet|dont|do not|change|different|instead)\b/.test(
        request
      )
    ) {
      return false;
    }

    return /\b(yes|yeah|yep|please do|go ahead|book it|confirm it|confirm booking|please confirm|that works|sounds good|thats fine)\b/.test(
      request
    );
  };

const isExplicitBookingDecline =
  (parsed = {}) =>
    /\b(no|not yet|dont|do not|hold off|wait|not now)\b/.test(
      normalizeText(parsed.request || "")
    );

const isAvailabilityChangeRequest =
  (parsed = {}) => {
    if (
      parsed.preferred_date ||
      parsed.preferred_time
    ) {
      return true;
    }

    const request = normalizeText(
      parsed.request || ""
    );

    return /\b(change|different|another|instead|reschedule|move)\b/.test(
      request
    ) &&
      /\b(time|date|slot|appointment|service|tour)\b/.test(
        request
      );
  };

const isBookingDetailUpdateRequest =
  (parsed = {}) =>
    /\b(name|email|phone|guest|guests|people|person|adult|adults|child|children)\b/.test(
      normalizeText(parsed.request || "")
    );

const buildConfirmedBookingMessage =
  (context) => {
    const slot =
      context.confirmedAppointment ||
      context.selectedAppointmentSlot;
    const bookingId =
      context.booking?.bookingId ||
      context.booking?.bookingUuid ||
      "your reference";

    return `Tell the caller their booking is confirmed for ${slot?.detail}. Their confirmation number is ${bookingId}. Use one or two short sentences.`;
  };

const resetSelectedBookingForLookup =
  (
    context,
    { clearSelectedItem = false } = {}
  ) => {
    context.selectedAppointmentSlot =
      null;
    context.confirmedAppointment =
      null;
    context.booking =
      createEmptyBookingState();

    if (clearSelectedItem) {
      context.selectedFareharborItem =
        null;
    }
  };

const clearBookingArtifacts = (
  booking = {}
) => ({
  ...booking,
  validationResult: null,
  validatedCustomerDetails:
    null,
  bookingId: null,
  bookingUuid: null,
  confirmationUrl: null,
  confirmedBooking: null,
});

const clearBookingFieldsForRequest =
  (
    customerDetails = {},
    request = ""
  ) => {
    const normalizedRequest =
      normalizeText(request);
    const nextDetails = {
      ...customerDetails,
      contact: {
        ...(customerDetails.contact || {}),
      },
    };

    if (
      /\b(name)\b/.test(
        normalizedRequest
      )
    ) {
      nextDetails.name = "";
      nextDetails.contact.name = "";
    }

    if (
      /\b(email)\b/.test(
        normalizedRequest
      )
    ) {
      nextDetails.email = "";
      nextDetails.contact.email = "";
    }

    if (
      /\b(phone|number|mobile)\b/.test(
        normalizedRequest
      )
    ) {
      nextDetails.phone = "";
      nextDetails.contact.phone =
        "";
    }

    if (
      /\b(guest|guests|people|person|adult|adults|child|children)\b/.test(
        normalizedRequest
      )
    ) {
      nextDetails.guestCount = null;
      nextDetails.customerSelections =
        [];
      nextDetails.customerCustomFieldValues =
        [];
    }

    return nextDetails;
  };

const createConfirmedAppointmentRecord =
  (
    context,
    bookingResult
  ) => ({
    ...context.selectedAppointmentSlot,
    bookingId:
      bookingResult.bookingId,
    bookingUuid:
      bookingResult.bookingUuid,
    confirmationUrl:
      bookingResult.confirmationUrl,
    customerDetails:
      context.booking
        .validatedCustomerDetails ||
      context.booking.customerDetails,
    validationResult:
      context.booking.validationResult,
  });

const refreshAlternativeSlotsForItem =
  async (context, staleSlot) => {
    if (
      !context.selectedFareharborItem
    ) {
      return [];
    }

    const freshSlots =
      await fetchFareharborApiSlotsForItem(
        context.selectedFareharborItem,
        {}
      );

    return prepareAppointmentSlots(
      freshSlots.filter(
        (slot) =>
          String(
            slot.fareharborAvailabilityId
          ) !==
          String(
            staleSlot
              ?.fareharborAvailabilityId
          )
      )
    );
  };

const handleValidationFailure =
  async (
    validationResult,
    context
  ) => {
    if (
      validationResult.reason ===
      "slot_unavailable"
    ) {
      const staleSlot =
        context.selectedAppointmentSlot;

      context.selectedAppointmentSlot =
        null;
      context.confirmedAppointment =
        null;

      try {
        const alternativeSlots =
          await refreshAlternativeSlotsForItem(
            context,
            staleSlot
          );
        context.availableAppointmentSlots =
          alternativeSlots;
        context.booking = {
          ...clearBookingArtifacts(
            context.booking
          ),
          status: "failed",
          validationResult,
        };

        if (!alternativeSlots.length) {
          return {
            output: {
              status:
                "selected_slot_unavailable",
              slots: [],
            },
            responseInstruction:
              "Tell the caller their selected time is no longer available and there are no other current slots for that service right now. Ask them to try again later. Do not say the appointment is confirmed or booked, and do not add any extra closing phrase.",
            skipFollowUp: false,
          };
        }

        return {
          output: {
            status:
              "selected_slot_unavailable",
            slots: alternativeSlots,
          },
          responseInstruction:
            `Tell the caller their selected time is no longer available. Then offer only these current slots for the same service: ${listAppointmentOptions(alternativeSlots)}. Ask which option they would like. Do not say the appointment is confirmed or booked, and do not add any extra closing phrase.`,
          skipFollowUp: false,
        };
      } catch (error) {
        console.error(
          "Failed to refresh FareHarbor availability after validation failure:",
          error.message
        );

        context.booking = {
          ...clearBookingArtifacts(
            context.booking
          ),
          status: "failed",
          validationResult,
        };

        return {
          output: {
            status:
              "validation_failed",
          },
          responseInstruction:
            "Tell the caller you cannot complete the booking check right now and ask them to try again shortly. Do not mention internal errors, and do not add any extra closing phrase.",
          skipFollowUp: false,
        };
      }
    }

    if (
      validationResult.reason ===
      "invalid_customer_information"
    ) {
      const invalidFields =
        mapValidationHintsToFields(
          context,
          validationResult.fieldHints
        );
      if (validationResult.fieldHints?.includes("email") && !context.booking?.customerDetails?.email) {
        return {
          output: { status: "provider_requires_email" },
          responseInstruction: "Explain gently that the booking provider requires an email for this booking. Ask whether the caller would like to provide one; if they decline, offer to connect them to a colleague. Never invent an email or claim the booking is confirmed.",
          skipFollowUp: false,
        };
      }
      const fallbackFields =
        invalidFields.length
          ? invalidFields
          : context.booking
              ?.requirements
              ?.requiredFields || [];
      const customerDetails =
        clearInvalidBookingFields(
          context.booking
            ?.customerDetails || {},
          fallbackFields
        );

      context.booking = {
        ...clearBookingArtifacts(
          context.booking
        ),
        status: "collecting_details",
        customerDetails,
        validationResult,
        requirements: {
          ...(context.booking
            ?.requirements || {}),
          missingFields:
            fallbackFields,
        },
      };

      return {
        output: {
          status:
            "collecting_booking_details",
          slot:
            context.selectedAppointmentSlot,
          booking:
            context.booking.requirements,
        },
        responseInstruction:
          `Tell the caller you still need their ${buildBookingPrompt(fallbackFields)} for the selected booking. Do not say the appointment is confirmed or booked, and do not add any extra closing phrase.`,
        skipFollowUp: false,
      };
    }

    context.booking = {
      ...clearBookingArtifacts(
        context.booking
      ),
      status: "failed",
      validationResult,
    };

    return {
      output: {
        status: "validation_failed",
      },
      responseInstruction:
        "Tell the caller you cannot complete the booking check right now and ask them to try again shortly. Do not mention internal errors, and do not add any extra closing phrase.",
      skipFollowUp: false,
    };
  };

const validateSelectedSlotIfReady =
  async (context) => {
    if (
      context.booking?.status !==
        "ready_for_validation" ||
      !context.selectedAppointmentSlot
        ?.fareharborAvailabilityId
    ) {
      return null;
    }

    try {
      const validationResult =
        await validateFareharborBooking({
          availabilityId:
            context
              .selectedAppointmentSlot
              .fareharborAvailabilityId,
          customerDetails:
            context.booking
              .customerDetails,
        });

      if (!validationResult.valid) {
        return handleValidationFailure(
          validationResult,
          context
        );
      }

      context.booking = {
        ...context.booking,
        status: "validated",
        validationResult,
        validatedCustomerDetails:
          cloneBookingDetails(
            context.booking
              .customerDetails
          ),
      };

      return {
        output: {
          status: "validated",
          slot:
            context.selectedAppointmentSlot,
          booking: context.booking,
        },
        responseInstruction:
          buildValidatedBookingSummary(
            context
          ),
        skipFollowUp: false,
      };
    } catch (error) {
      console.error(
        "FareHarbor booking validation failed:",
        error.message
      );

      context.booking = {
        ...clearBookingArtifacts(
          context.booking
        ),
        status: "failed",
        validationResult: {
          valid: false,
          reason:
            "validation_unavailable",
        },
      };

      return {
        output: {
          status: "validation_failed",
        },
        responseInstruction:
          "Tell the caller you cannot complete the booking check right now and ask them to try again shortly. Do not mention internal errors, and do not add any extra closing phrase.",
        skipFollowUp: false,
      };
    }
  };

const createFareharborBookingIfConfirmed =
  async (context) => {
    if (
      context.booking?.status ===
        "confirmed" &&
      context.booking?.bookingId
    ) {
      return {
        output: {
          status: "confirmed",
          slot:
            context.confirmedAppointment,
          booking: context.booking,
        },
        responseInstruction:
          buildConfirmedBookingMessage(
            context
          ),
        skipFollowUp: false,
      };
    }

    if (
      context.booking?.status !==
        "validated" ||
      !context.selectedAppointmentSlot
        ?.fareharborAvailabilityId
    ) {
      return {
        output: {
          status: "booking_not_ready",
        },
        responseInstruction:
          "Tell the caller you still need to finish checking the booking details before you can confirm it. Do not say the appointment is confirmed or booked, and do not add any extra closing phrase.",
        skipFollowUp: false,
      };
    }

    const validatedCustomerDetails =
      cloneBookingDetails(
        context.booking
          .validatedCustomerDetails ||
          context.booking.customerDetails
      );

    try {
      const revalidationResult =
        await validateFareharborBooking({
          availabilityId:
            context
              .selectedAppointmentSlot
              .fareharborAvailabilityId,
          customerDetails:
            validatedCustomerDetails,
        });

      if (!revalidationResult.valid) {
        context.booking = {
          ...clearBookingArtifacts(
            context.booking
          ),
          status: "failed",
          validationResult:
            revalidationResult,
        };

        return handleValidationFailure(
          revalidationResult,
          context
        );
      }

      context.booking = {
        ...context.booking,
        status: "validated",
        validationResult:
          revalidationResult,
        validatedCustomerDetails,
      };

      const bookingResult =
        await createFareharborBooking({
          availabilityId:
            context
              .selectedAppointmentSlot
              .fareharborAvailabilityId,
          customerDetails:
            validatedCustomerDetails,
        });

      if (!bookingResult.created) {
        context.booking = {
          ...clearBookingArtifacts(
            context.booking
          ),
          status: "failed",
          validationResult:
            bookingResult,
        };

        return handleValidationFailure(
          bookingResult,
          context
        );
      }

      context.booking = {
        ...clearBookingArtifacts(
          context.booking
        ),
        status: "confirmed",
        bookingId:
          bookingResult.bookingId,
        bookingUuid:
          bookingResult.bookingUuid,
        confirmationUrl:
          bookingResult.confirmationUrl,
        confirmedBooking:
          bookingResult.booking,
        validatedCustomerDetails,
      };
      context.confirmedAppointment =
        createConfirmedAppointmentRecord(
          context,
          bookingResult
        );

      return {
        output: {
          status: "confirmed",
          slot:
            context.confirmedAppointment,
          booking: context.booking,
        },
        responseInstruction:
          buildConfirmedBookingMessage(
            context
          ),
        skipFollowUp: false,
      };
    } catch (error) {
      console.error(
        "FareHarbor booking creation failed:",
        error.message
      );

      context.booking = {
        ...clearBookingArtifacts(
          context.booking
        ),
        status: "failed",
      };

      return {
        output: {
          status: "booking_failed",
        },
        responseInstruction:
          "Tell the caller you cannot complete the booking right now and ask them to try again shortly. Do not mention internal errors, and do not add any extra closing phrase.",
        skipFollowUp: false,
      };
    }
  };

const parseFareharbourSlots = (
  icsText
) => {
  const lines = unfoldIcsLines(icsText);
  const slots = [];
  let event = null;

  for (const line of lines) {
    if (line === "BEGIN:VEVENT") {
      event = {};
      continue;
    }

    if (line === "END:VEVENT") {
      if (
        event?.start &&
        event.status !== "CANCELLED"
      ) {
        slots.push({
          uid: event.uid || "",
          title: event.summary || "",
          start: event.start,
          end: event.end || null,
          dateKey: getSlotDateKey(
            event.start
          ),
          timeKey: getSlotTimeKey(
            event.start
          ),
        });
      }
      event = null;
      continue;
    }

    if (!event) {
      continue;
    }

    const colonIndex = line.indexOf(":");
    if (colonIndex === -1) {
      continue;
    }

    const propertyPart = line.slice(
      0,
      colonIndex
    );
    const value = line.slice(
      colonIndex + 1
    );
    const propertyName =
      propertyPart
        .split(";")[0]
        .toUpperCase();
    const parameters =
      parseIcsParameters(
        propertyPart
      );

    if (propertyName === "DTSTART") {
      event.start = parseIcsDate(
        value,
        parameters
      );
    }

    if (propertyName === "DTEND") {
      event.end = parseIcsDate(
        value,
        parameters
      );
    }

    if (propertyName === "SUMMARY") {
      event.summary = value;
    }

    if (propertyName === "UID") {
      event.uid = value;
    }

    if (propertyName === "STATUS") {
      event.status =
        value.toUpperCase();
    }
  }

  return slots.sort(
    (a, b) => a.start - b.start
  );
};

const fetchFareharbourSlots = async () => {
  const now = new Date();
  const cachedSlots =
    fareharbourSlotsCache.slots.filter(
      (slot) => slot.start > now
    );

  if (
    fareharbourSlotsCache.fetchedAt &&
    now.getTime() -
      fareharbourSlotsCache.fetchedAt <
      FAREHARBOUR_CACHE_TTL_MS
  ) {
    return cachedSlots;
  }

  if (fareharbourSlotsCache.pendingRequest) {
    const slots =
      await fareharbourSlotsCache.pendingRequest;
    return slots.filter(
      (slot) => slot.start > now
    );
  }

  fareharbourSlotsCache.pendingRequest =
    (async () => {
      const response = await fetch(
        buildFareharbourCalendarUrl()
      );

      if (!response.ok) {
        throw new Error(
          `FareHarbor calendar request failed with status ${response.status}`
        );
      }

      const icsText =
        await response.text();
      const slots =
        parseFareharbourSlots(icsText);

      fareharbourSlotsCache = {
        fetchedAt: Date.now(),
        slots,
        pendingRequest: null,
      };

      return slots;
    })();

  try {
    const slots =
      await fareharbourSlotsCache.pendingRequest;
    return slots.filter(
      (slot) => slot.start > now
    );
  } catch (error) {
    fareharbourSlotsCache.pendingRequest =
      null;
    throw error;
  }
};

const getRequestedSlotNumber = (
  parsed = {}
) => {
  if (
    Number.isInteger(
      parsed.selected_slot_number
    )
  ) {
    return parsed.selected_slot_number;
  }

  const request = normalizeText(
    parsed.request || ""
  );
  const numberMatch = request.match(
    /\b(?:option|slot)?\s*([123])\b/
  );

  if (numberMatch) {
    return Number(numberMatch[1]);
  }

  if (
    /\b(first|one)\b/.test(request)
  ) {
    return 1;
  }

  if (
    /\b(second|two)\b/.test(request)
  ) {
    return 2;
  }

  if (
    /\b(third|three)\b/.test(request)
  ) {
    return 3;
  }

  return null;
};

const normalizePreferredTime = (
  value = ""
) => {
  const normalized =
    normalizeText(value);

  if (!normalized) {
    return "";
  }

  const timeMatch = normalized.match(
    /\b(\d{1,2})(?::?(\d{2}))?\s*(am|pm)?\b/
  );

  if (!timeMatch) {
    return normalized;
  }

  let hour = Number(timeMatch[1]);
  const minute = Number(
    timeMatch[2] || 0
  );
  const meridiem = timeMatch[3];

  if (meridiem === "pm" && hour < 12) {
    hour += 12;
  }

  if (meridiem === "am" && hour === 12) {
    hour = 0;
  }

  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
};

const filterSlotsByPreference = (
  slots,
  parsed = {}
) => {
  const preferredDate =
    parsed.preferred_date || "";
  const preferredTime =
    normalizePreferredTime(
      parsed.preferred_time || ""
    );
  const normalizedRequest =
    normalizeText(parsed.request || "");

  return slots.filter((slot) => {
    if (
      preferredDate &&
      slot.dateKey !== preferredDate
    ) {
      return false;
    }

    if (
      preferredTime &&
      slot.timeKey !== preferredTime
    ) {
      return false;
    }

    if (
      !preferredTime &&
      /\bmorning\b/.test(
        normalizedRequest
      )
    ) {
      return (
        Number(
          slot.timeKey.slice(0, 2)
        ) < 12
      );
    }

    if (
      !preferredTime &&
      /\bafternoon\b/.test(
        normalizedRequest
      )
    ) {
      const hour = Number(
        slot.timeKey.slice(0, 2)
      );
      return hour >= 12 && hour < 17;
    }

    if (
      !preferredTime &&
      /\bevening\b/.test(
        normalizedRequest
      )
    ) {
      return (
        Number(
          slot.timeKey.slice(0, 2)
        ) >= 17
      );
    }

    return true;
  });
};

const prepareAppointmentSlots = (
  slots
) =>
  slots
    .slice(0, APPOINTMENT_SLOT_LIMIT)
    .map((slot, index) => ({
      ...slot,
      option: index + 1,
      uid: slot.uid,
      title: slot.title,
      date: slot.dateKey,
      time: slot.timeKey,
      detail: formatAppointmentSlot(
        slot
      ),
    }));

const listAppointmentOptions = (
  slots
) =>
  slots
    .map(
      (slot) =>
        `option ${slot.option}: ${slot.detail}`
    )
    .join("; ");

const handleAppointmentRequest =
  async (parsed, context) => {
    if (!context.preBooking?.confirmed) {
      return {
        output: { status: "details_confirmation_required" },
        responseInstruction: "Before checking availability, gently collect the caller's craft, full name, phone number and number of guests. Ask for an email address but accept if they decline. Read the details back and ask the caller to confirm or correct them. Use collect_booking_details to save each answer and their explicit confirmation.",
        skipFollowUp: false,
      };
    }
    if (!context.selectedAppointmentSlot && !context.availableAppointmentSlots?.length && !parsed.preferred_date) {
      return {
        output: { status: "date_required" },
        responseInstruction: "Ask the caller which date and time they would like before checking availability.",
        skipFollowUp: false,
      };
    }
    parsed.request = `${context.preBooking.service} ${parsed.request || ""}`;
    const selectedSlotNumber =
      getRequestedSlotNumber(parsed);
    const hasConfirmedBooking =
      context.booking?.status ===
        "confirmed" &&
      Boolean(context.booking?.bookingId);

    if (
      hasConfirmedBooking &&
      isExplicitBookingConfirmation(
        parsed
      )
    ) {
      return {
        output: {
          status: "confirmed",
          slot:
            context.confirmedAppointment,
          booking: context.booking,
        },
        responseInstruction:
          buildConfirmedBookingMessage(
            context
          ),
        skipFollowUp: false,
      };
    }

    if (hasConfirmedBooking) {
      if (
        parsed.intent ===
          "find_availability" ||
        selectedSlotNumber ||
        isAvailabilityChangeRequest(
          parsed
        )
      ) {
        const clearSelectedItem =
          /\bservice\b|\btour\b/.test(
            normalizeText(
              parsed.request || ""
            )
          );
        resetSelectedBookingForLookup(
          context,
          { clearSelectedItem }
        );
      } else if (
        isBookingDetailUpdateRequest(
          parsed
        ) ||
        isExplicitBookingDecline(
          parsed
        )
      ) {
        return {
          output: {
            status: "confirmed",
            slot:
              context.confirmedAppointment,
            booking: context.booking,
          },
          responseInstruction:
            "Tell the caller their booking is already confirmed, so you cannot change it in place here. Ask whether they would like you to check a new availability instead. Do not say a new booking has been created, and do not add any extra closing phrase.",
          skipFollowUp: false,
        };
      }
    }

    if (
      context.selectedAppointmentSlot &&
      context.booking?.status ===
        "validated"
    ) {
      if (
        selectedSlotNumber &&
        context.availableAppointmentSlots
          ?.length
      ) {
        context.selectedAppointmentSlot =
          null;
        context.confirmedAppointment =
          null;
        context.booking =
          clearBookingArtifacts({
            ...context.booking,
            status: "none",
          });
      } else if (
        isExplicitBookingConfirmation(
          parsed
        )
      ) {
        return createFareharborBookingIfConfirmed(
          context
        );
      } else if (
        isExplicitBookingDecline(
          parsed
        )
      ) {
        context.booking = {
          ...clearBookingArtifacts(
            context.booking
          ),
          status: "ready_for_validation",
          customerDetails:
            context.booking
              .customerDetails,
          requirements:
            context.booking
              .requirements,
        };

        return {
          output: {
            status:
              "awaiting_booking_confirmation",
            slot:
              context.selectedAppointmentSlot,
            booking: context.booking,
          },
          responseInstruction:
            "Tell the caller that is fine and ask what they would like to change. Do not say the appointment is confirmed or booked, and do not add any extra closing phrase.",
          skipFollowUp: false,
        };
      } else if (
        isAvailabilityChangeRequest(
          parsed
        )
      ) {
        const clearSelectedItem =
          /\bservice\b|\btour\b/.test(
            normalizeText(
              parsed.request || ""
            )
          );
        resetSelectedBookingForLookup(
          context,
          { clearSelectedItem }
        );
      } else if (
        isBookingDetailUpdateRequest(
          parsed
        )
      ) {
        context.booking = {
          ...clearBookingArtifacts(
            context.booking
          ),
          status: "collecting_details",
          customerDetails:
            clearBookingFieldsForRequest(
              context.booking
                .customerDetails || {},
              parsed.request || ""
            ),
          requirements:
            context.booking
              .requirements,
        };
      } else {
        return {
          output: {
            status:
              "awaiting_booking_confirmation",
            slot:
              context.selectedAppointmentSlot,
            booking: context.booking,
          },
          responseInstruction:
            buildValidatedBookingSummary(
              context
            ),
          skipFollowUp: false,
        };
      }
    }

    if (
      selectedSlotNumber &&
      context.availableAppointmentSlots
        ?.length
    ) {
      const selectedSlot =
        context.availableAppointmentSlots.find(
          (slot) =>
            slot.option === selectedSlotNumber
        );

      if (selectedSlot) {
        const bookingReadySlot =
          await buildSelectedSlotForBooking(
            selectedSlot,
            context
          );
        context.selectedAppointmentSlot =
          bookingReadySlot;
        context.confirmedAppointment =
          null;

        const validationResponse =
          await validateSelectedSlotIfReady(
            context
          );

        if (validationResponse) {
          return validationResponse;
        }

        return buildSelectedSlotResponse(
          bookingReadySlot,
          context
        );
      }
    }

    if (
      context.selectedAppointmentSlot &&
      context.booking?.requirements &&
      !parsed.preferred_date &&
      !parsed.preferred_time
    ) {
      updateCollectedBookingDetails(
        parsed,
        context
      );

      if (
        context.booking?.status ===
          "collecting_details" &&
        context.booking.requirements
          .missingFields.length
      ) {
        return {
          output: {
            status:
              "collecting_booking_details",
            slot:
              context.selectedAppointmentSlot,
            booking:
              context.booking.requirements,
          },
          responseInstruction:
            `Tell the caller you still need their ${buildBookingPrompt(
              context.booking.requirements
                .missingFields
            )} for the selected booking. Do not say the appointment is confirmed or booked, and do not add a generic closing phrase.`,
          skipFollowUp: false,
        };
      }

      if (
        context.booking?.status ===
        "ready_for_validation"
      ) {
        const validationResponse =
          await validateSelectedSlotIfReady(
            context
          );

        if (validationResponse) {
          return validationResponse;
        }
      }

      if (
        context.booking?.status ===
        "ready_for_validation"
      ) {
        return {
          output: {
            status:
              "ready_for_validation",
            slot:
              context.selectedAppointmentSlot,
            booking:
              context.booking,
          },
          responseInstruction:
            "Tell the caller you now have the booking details needed for the selected slot. Do not say the appointment is confirmed or booked, and do not add a generic closing phrase.",
          skipFollowUp: false,
        };
      }
    }

    const holdTimer = setTimeout(() => context.sendAppointmentLookupHoldMessage?.(), 5000);
    let appointmentSource;
    try {
      appointmentSource = await fetchAppointmentSlotsWithFallback(parsed, context);
    } finally {
      clearTimeout(holdTimer);
    }

    if (
      appointmentSource.status ===
      "service_selection_required"
    ) {
      context.availableAppointmentSlots =
        [];
      context.selectedAppointmentSlot =
        null;
      context.booking =
        createEmptyBookingState();

      if (
        !appointmentSource.items?.length
      ) {
        return {
          output: {
            status: "no_slots_found",
            slots: [],
          },
          responseInstruction:
            'Say exactly: "I’m sorry, I couldn’t find any available slots at the moment. Please do try us again shortly. Thank you for calling Marlow Boating, and have a lovely day."',
          endCallAfterResponse: true,
          skipFollowUp: false,
        };
      }

      return {
        output: {
          status:
            "service_selection_required",
          services:
            appointmentSource.items,
        },
        responseInstruction:
          `Ask the caller which service they want to book before checking times. Offer only these services: ${listFareharborServices(appointmentSource.items)}. Do not add any extra closing phrase.`,
        skipFollowUp: false,
      };
    }

    if (
      appointmentSource.status ===
      "ambiguous"
    ) {
      context.availableAppointmentSlots =
        [];
      context.selectedAppointmentSlot =
        null;
      context.booking =
        createEmptyBookingState();

      return {
        output: {
          status:
            "service_selection_ambiguous",
          services:
            appointmentSource.items,
        },
        responseInstruction:
          `Tell the caller you need the exact service name before checking times. Ask them to choose from only these matching services: ${listFareharborServices(appointmentSource.items)}. Do not add any extra closing phrase.`,
        skipFollowUp: false,
      };
    }

    const allUpcomingSlots =
      appointmentSource.slots || [];
    const preferredSlots =
      filterSlotsByPreference(
        allUpcomingSlots,
        parsed
      );
    const hasSpecificPreference =
      Boolean(
        parsed.preferred_date ||
          parsed.preferred_time ||
          /\bmorning\b|\bafternoon\b|\bevening\b/.test(
            normalizeText(
              parsed.request || ""
            )
          )
      );
    const hasExactPreferredSlot =
      Boolean(
        parsed.preferred_date &&
          parsed.preferred_time
      );

    if (
      hasExactPreferredSlot &&
      preferredSlots.length
    ) {
      const [slot] =
        prepareAppointmentSlots(
          preferredSlots
        );
      context.availableAppointmentSlots =
        [slot];
      const bookingReadySlot =
        await buildSelectedSlotForBooking(
          slot,
          context
        );
      context.selectedAppointmentSlot =
        bookingReadySlot;
      context.confirmedAppointment =
        null;

      const validationResponse =
        await validateSelectedSlotIfReady(
          context
        );

      if (validationResponse) {
        return validationResponse;
      }

      return buildSelectedSlotResponse(
        bookingReadySlot,
        context
      );
    }

    if (
      hasSpecificPreference &&
      preferredSlots.length
    ) {
      const matchingSlots =
        prepareAppointmentSlots(
          preferredSlots
        );
      context.availableAppointmentSlots =
        matchingSlots;
      context.selectedAppointmentSlot =
        null;
      context.booking =
        createEmptyBookingState();

      return {
        output: {
          status: "preferred_slots_found",
          slots: matchingSlots,
        },
        responseInstruction:
          `Tell the caller you found availability matching their request. Offer only these slots: ${listAppointmentOptions(matchingSlots)}. Ask which option they would like. Do not add any extra closing phrase.`,
        skipFollowUp: false,
      };
    }

    const nextSlots =
      prepareAppointmentSlots(
        allUpcomingSlots
      );
    context.availableAppointmentSlots =
      nextSlots;
    context.selectedAppointmentSlot =
      null;
    context.booking =
      createEmptyBookingState();

    if (!nextSlots.length) {
      return {
        output: {
          status: "no_slots_found",
          slots: [],
        },
        responseInstruction:
          'Say exactly: "I’m sorry, I couldn’t find any available slots at the moment. Please do try us again shortly. Thank you for calling Marlow Boating, and have a lovely day."',
        endCallAfterResponse: true,
        skipFollowUp: false,
      };
    }

    if (
      hasSpecificPreference &&
      !preferredSlots.length
    ) {
      return {
        output: {
          status:
            "preferred_slot_unavailable",
          slots: nextSlots,
        },
        responseInstruction:
          `Tell the caller that their requested time is not available. Then offer only these upcoming slots: ${listAppointmentOptions(nextSlots)}. Ask which option they would like. Do not add any extra closing phrase.`,
        skipFollowUp: false,
      };
    }

    return {
      output: {
        status: "available_slots",
        slots: nextSlots,
      },
      responseInstruction:
        `Offer only these next available appointment slots: ${listAppointmentOptions(nextSlots)}. Ask which option they would like. Do not add any extra closing phrase.`,
      skipFollowUp: false,
    };
  };

const createTransferTwiml = (destinationNumber) => {
  const VoiceResponse = twilio.twiml.VoiceResponse;
  const response = new VoiceResponse();
  response.say({ voice: "alice", language: "en-GB" }, "I'll connect you to a colleague who can help with your question. Please hold, and thank you for your patience.");
  response.dial(
    {
      answerOnBridge: true,
      timeout: 25,
      action: `https://${DOMAIN}/transfer-result`,
      method: "POST",
    },
    destinationNumber
  );
  return response.toString();
};

fastify.post("/transfer-result", async (req, reply) => {
  const status = req.body?.DialCallStatus || "unknown";
  console.log("Live agent dial result:", status, "call:", req.body?.CallSid);
  const response = new twilio.twiml.VoiceResponse();
  if (status !== "completed") {
    response.say({ voice: "alice", language: "en-GB" }, "I'm sorry, our colleague isn't available to answer right now. Please try calling us again shortly. Thank you for calling Marlow Boating, and have a lovely day.");
  }
  response.hangup();
  return reply.header("Content-Type", "text/xml").send(response.toString());
});

const reconnectWebSocket = (
  ws,
  url,
  options = {}
) => {
  const reconnectDelay = 5000;

  ws.on("close", () => {
    console.log("WebSocket closed. Attempting to reconnect...");

    setTimeout(() => {
      const newWs = new WebSocket(
        url,
        options
      );

      reconnectWebSocket(
        newWs,
        url,
        options
      );
    }, reconnectDelay);
  });

  ws.on("error", (error) => {
    console.error("WebSocket error:", error);
    ws.close();
  });
};

fastify.get("/", async () => ({
  message: "Incoming call AI Phase 2 server running.",
}));

fastify.get("/scripts", (req, res) =>
  res.send([])
);

fastify.post("/voice", async (req, reply) => {
  const incomingCallSid = req.body.CallSid;

  callSessions[incomingCallSid] = {
    FROM_NUMBER: req.body.From,
    TO_NUMBER: req.body.To,
    createdAt: Date.now(),
  };

  try {
    const twimlResponse = generateTwiml(DOMAIN);

    reply
      .header("Content-Type", "text/xml")
      .send(twimlResponse);
  } catch (err) {
    console.error("Error in /voice route:", err);
    reply.status(500).send("Server Error");
  }
});

fastify.register(async function (fastifyInstance) {
  fastifyInstance.get(
    "/media-stream",
    { websocket: true },
    async (conn) => {
      console.log("Twilio WebSocket connected");

      const today = new Date();

      const wsContext = {
        SYSTEM_TAG: "A",
        FROM_NUMBER: "",
        TO_NUMBER: "",
        firstTimer: Date.now(),
        secondTimer: null,
        durationString: "",
        callSid: "",
        streamSid: "",
        dateNow: today.toLocaleDateString(
          "en-US",
          {
            day: "2-digit",
            month: "long",
            year: "numeric",
          }
        ),
        timeNow: today.toLocaleTimeString(),
        faqMatched: null,
        faqEscalated: false,
        transferReason: "",
        appointmentRequested: false,
        availableAppointmentSlots: [],
        selectedAppointmentSlot: null,
        selectedFareharborItem: null,
        booking:
          createEmptyBookingState(),
        confirmedAppointment: null,
        preBooking: { details: {}, service: "", emailAsked: false, confirmed: false },
        transferRequested: false,
        transferSucceeded: false,
        lastToolUsed: "",
        lastFaqId: "",
      };

      let aiWs;

      try {
        aiWs = new WebSocket(
          `wss://api.openai.com/v1/realtime?model=${REALTIME_MODEL}`,
          {
            headers: {
              Authorization: `Bearer ${OPENAI_API_KEY}`,
            },
          }
        );

        /*reconnectWebSocket(
          aiWs,
          "wss://api.openai.com/v1/realtime?model=gpt-4o-mini-realtime-preview-2024-12-17",
          {
            headers: {
              Authorization: `Bearer ${OPENAI_API_KEY}`,
              "OpenAI-Beta": "realtime=v1",
            },
          }
        );*/
      } catch (err) {
        console.error(
          "Failed to connect to OpenAI WebSocket:",
          err
        );
        return;
      }

      let assistantIsSpeaking = false;
      let waitingForTurnToFinish = false;
      let toolCallBuffer = "";
      let closingResponseId = null;
      let closingAudioSent = false;
      let closingMarkPending = false;
      let latestMediaTimestamp = 0;
      let playingAudio = null;
      const interruptedResponses = new Set();

      const sendAssistantFollowUp = (
        instruction, endCallAfterResponse = false
      ) => {
        if (
          !instruction ||
          aiWs.readyState !== WebSocket.OPEN
        ) {
          return;
        }

        aiWs.send(
          JSON.stringify({
            type: "response.create",
            response: {
              instructions: instruction,
              ...(endCallAfterResponse ? { metadata: { purpose: "end_call_no_availability" } } : {}),
              output_modalities: [
                "audio",
              ],
            },
          })
        );
      };

      const sendAppointmentLookupHoldMessage =
        () => {
          sendAssistantFollowUp(
            'Say exactly: "Stay with me, I am checking availability for you."'
          );
        };

      wsContext.sendAppointmentLookupHoldMessage =
        sendAppointmentLookupHoldMessage;

      const initSession = () => {
        try {
          if (
            aiWs.readyState !==
            WebSocket.OPEN
          ) {
            console.error(
              "Skipping session init because OpenAI WebSocket is not open."
            );
            return;
          }

          aiWs.send(
            JSON.stringify({
              type: "session.update",
              session: {
                type: "realtime",
                audio: {
                  input: {
                    format: {
                      type: "audio/pcmu",
                    },
                    transcription: {
                      model: TRANSCRIPTION_MODEL,
                      language: "en",
                    },
                    turn_detection: {
                      type: "semantic_vad",
                      eagerness: "medium",
                      create_response: true,
                      interrupt_response: true,
                    },
                  },
                  output: {
                    format: {
                      type: "audio/pcmu",
                    },
                    voice: VOICE,
                    speed: AUDIO_OUTPUT_SPEED,
                  },
                },
                // Business-specific answers must come from the FAQ source rather than
                // model knowledge so the voice agent does not invent company information.
                instructions: `You are a short, calm phone receptionist for ${BUSINESS_NAME}.

You are answering the phone. Your first spoken response on every call must be exactly: "${BUSINESS_GREETING}"
Today is ${wsContext.dateNow}.

Rules:
- ${VOICE_STYLE_INSTRUCTIONS}
- Keep phone responses brief, warm, and direct.
- Speak clearly and naturally for a phone call, with short sentences and no hype.
- Do not speak quickly. The caller should feel the pace is calm, attentive, and human.
- Listen patiently when the caller speaks or interrupts. Once they pause, briefly acknowledge their point with a natural "right", "yes", "I see", or "mm-hm" when appropriate, then address what they said. Vary the acknowledgement and avoid repeating it on every turn. Do not talk over the caller.
- Use natural British English vocabulary and tone.
- Avoid sounding robotic, overly cheerful, or like you are reading from a script.
- Answer the caller's actual question first, then stop unless a useful next step is obvious.
- Engage naturally with the caller: a brief acknowledgement is fine, then ask one relevant follow-up question when it helps move the call forward.
- Do not add padding, summaries of your abilities, or generic closing phrases.
- Never say things like "I hope that helps", "please let me know what else I can help with", "I'm here to help in any way I can", or "I've got lots of information".
- Do not ask "anything else?" after every answer. Ask a specific, useful question instead, or say nothing more.
- Give a complete answer to the caller's actual question. Prefer concise, natural sentences, but use as many as needed to include the relevant facts, conditions, and requested options; never leave out necessary information just to keep the answer short.
- For prices, always say the currency explicitly in spoken form, for example "twenty pounds", never just "twenty". When a caller asks for a specific craft's prices without specifying a hire duration, give all the prices and durations listed for that craft, including relevant weekday and weekend differences. If they ask for a specific duration, give the price for that duration and any applicable conditions. Do not invent a price or duration that is not in the knowledge base.
- When the caller indicates they are ending the conversation, respond with a warm, natural goodbye and thank them for calling Marlow Boating. For example, say "Thanks for calling Marlow Boating. Take care, and have a lovely day." Vary the wording naturally. Do not ask another question or restart the conversation after the goodbye.
- For business questions, understand the caller's meaning and the conversation so far. Consult the approved knowledge base below directly; the caller does not need to use the same words as an FAQ. Consider all relevant entries, not just the first one, and combine them only when they consistently apply.
- Explain supported facts in your own natural, warm conversational wording; FAQ answers are source material, not a script to repeat word for word. Preserve every relevant condition, limitation, amount, age and safety detail. Never add business facts, promise an outcome, or claim an action has been completed without confirmation from the appropriate tool.
- If the question or applicable policy is unclear, ask one short relevant clarification and use the answer and earlier context to reconsider the knowledge base. For example, ask which craft a dog will be on when the powered and unpowered policies differ. Do not guess or choose a policy when important details are missing.
- If after clarification the approved information is missing, conflicting, or does not clearly support an answer, or the caller needs a decision or action you cannot perform, gently explain you want to make sure they receive accurate guidance and ask whether they would like to speak to a colleague. Never invent an answer. If they explicitly agree, call transfer_to_live_agent with reason faq_unavailable and caller_confirmed true. If they decline, respect their choice and offer to help with another question. Do not transfer merely because the caller used different wording.
- If the caller explicitly asks for a person, agent, representative, or human help, call transfer_to_live_agent with reason human_request and caller_confirmed true. The transfer system will announce the connection and ask them to hold; do not repeat the announcement before calling the tool.
- For a booking, first gently collect the craft or service, full name, contact phone number, and number of guests, one question at a time. Ask for an email address and accept a refusal without pressure. Use collect_booking_details whenever the caller gives or corrects these details, including when they decline email. Do not assume the caller's number is correct: ask which number they prefer.
- Read back the collected details conversationally in natural spoken sentences, without field labels or a list. For example: "Just to check, that's a boat for three people, booked under Fahad, and your contact number is ... You'd rather not give an email, is that all correct?" Adjust the wording naturally to the actual details, and ask if they are correct. If the caller corrects anything, update the details and read them back again. Only send confirmed true to collect_booking_details after the caller explicitly confirms the latest readback. Do not check availability before this confirmation.
- After the details are confirmed, immediately ask which date and time the caller would like. Do not say "whenever you are ready" or wait for permission to ask. Then call request_appointment with the date and time. If they have already supplied a date or time, acknowledge it and confirm it after the personal details are confirmed.
- After a slot is selected, collect any additional information required by the booking system. Email is optional unless the booking provider explicitly requires it; never invent an email. If the provider requires it and the caller declines, explain that the provider requires it and offer a transfer to a colleague.
- Before details are confirmed, save a named service using collect_booking_details. After confirmation, use request_appointment for date, time, service clarification, or slot selection.
- If you are collecting appointment details after a slot has been selected and the caller gives their name, phone number, email address, guest count, or customer-type details, call request_appointment again.
- If you have already given the final booking summary and the caller explicitly agrees to proceed, call request_appointment again with intent confirm_booking.
- If the caller does not agree yet or wants to change the time, service, guest count, or customer details after the final booking summary, call request_appointment again instead of assuming confirmation.
- If the caller accepts one of the offered appointment options, call request_appointment again with intent choose_slot and selected_slot_number.
- Once booking details are confirmed, call request_appointment with intent find_availability, preferred_date as YYYY-MM-DD when known, and preferred_time as HH:mm in 24-hour time when known.
- Appointment availability and slot selections must come from request_appointment. Do not invent availability, time slots, selections, or confirmations.
- You may answer small conversational questions naturally, such as who you are, but do not invent business facts that are not in the FAQ.
- Ask at most one short follow-up question only when it is genuinely needed to understand the caller's request.
- Never mention tools, APIs, the FAQ file, function calls, or internal logic.

Approved Marlow Boating knowledge base (each answer is approved source material, not a required spoken script):
${JSON.stringify(FAQ_ENTRIES.map(({ id, question, answer }) => ({ id, question, answer })))}`,
                output_modalities: [
                  "audio",
                ],
                tool_choice: "auto",
                tools: [
                  {
                    type: "function",
                    name: "collect_booking_details",
                    description: "Save booking details and corrections before checking availability. Confirm only after the caller explicitly agrees to the latest readback.",
                    parameters: {
                      type: "object",
                      properties: {
                        service: { type: "string", description: "Craft or service requested." },
                        name: { type: "string", description: "Caller full name." },
                        phone: { type: "string", description: "Caller preferred contact phone number." },
                        email: { type: "string", description: "Email address, only if provided." },
                        email_declined: { type: "boolean", description: "True only if caller declines to give an email." },
                        guest_count: { type: "integer", description: "Total number of guests." },
                        confirmed: { type: "boolean", description: "True only after explicit confirmation of the latest complete readback." }
                      }
                    }
                  },
                  {
                    type: "function",
                    name: "request_appointment",
                    description:
                      "Check FareHarbor appointment availability, offer the next slots, select the caller's chosen slot, collect the booking details, validate the booking, and create the FareHarbor booking only after the caller explicitly confirms.",
                    parameters: {
                      type: "object",
                      properties: {
                        intent: {
                          type: "string",
                          enum: [
                            "find_availability",
                            "choose_slot",
                            "confirm_booking",
                          ],
                          description:
                            "Use find_availability for new booking requests or preferred dates/times. Use choose_slot when the caller accepts one of the offered options. Use confirm_booking only when the caller explicitly agrees to proceed after hearing the final booking summary.",
                        },
                        request: {
                          type: "string",
                          description:
                            "The caller's appointment or booking request in plain language.",
                        },
                        selected_slot_number: {
                          type: "integer",
                          description:
                            "The offered slot number the caller chose, such as 1, 2, or 3.",
                        },
                        preferred_date: {
                          type: "string",
                          description:
                            "The caller's requested date as YYYY-MM-DD when they ask for a specific date.",
                        },
                        preferred_time: {
                          type: "string",
                          description:
                            "The caller's requested start time as HH:mm in 24-hour time when they ask for a specific time.",
                        },
                      },
                      required: [
                        "request",
                      ],
                    },
                  },
                  {
                    type: "function",
                    name: "transfer_to_live_agent",
                    description:
                      "Transfer the active caller to the configured live agent when they ask for a human or when the FAQ cannot answer reliably.",
                    parameters: {
                      type: "object",
                      properties: {
                        reason: {
                          type: "string",
                          description:
                            "Short reason for the transfer request, such as human_request or faq_unavailable.",
                        },
                        caller_confirmed: {
                          type: "boolean",
                          description: "True only when the caller explicitly agreed to this transfer or asked to speak to a person."
                        },
                      },
                      required: [
                        "reason", "caller_confirmed",
                      ],
                    },
                  },
                ],
              },
            })
          );

          aiWs.send(
            JSON.stringify({
              type: "response.create",
              response: {
                instructions: `Say exactly: "${BUSINESS_GREETING}"`,
                output_modalities: [
                  "audio",
                ],
              },
            })
          );

          console.log(
            "Session initialized with OpenAI."
          );
        } catch (err) {
          console.error(
            "Error during session.init:",
            err
          );
        }
      };

      aiWs.on("open", () => {
        console.log(
          "Connected to OpenAI realtime."
        );
        initSession();
      });

      aiWs.on(
        "message",
        async (msg) => {
          try {
            const res = JSON.parse(msg);

            if (res.type === "response.created" && res.response?.metadata?.purpose === "end_call_no_availability") {
              closingResponseId = res.response.id;
              closingAudioSent = false;
            }

            if (res.type === "response.done" && res.response?.id === closingResponseId) {
              if (res.response.status === "completed" && closingAudioSent && !interruptedResponses.has(res.response.id) && conn.socket.readyState === WebSocket.OPEN && wsContext.streamSid) {
                closingMarkPending = true;
                conn.socket.send(JSON.stringify({ event: "mark", streamSid: wsContext.streamSid, mark: { name: "no_availability_closing_complete" } }));
              } else {
                console.warn("Closing response did not complete; leaving the call open.");
              }
              closingResponseId = null;
            }

            if (res.type === "conversation.item.input_audio_transcription.completed") {
              console.log(`Caller said: ${res.transcript || ""}`);
            }

            if (res.type === "conversation.item.input_audio_transcription.failed") {
              console.error("Caller transcription failed:", res.error);
            }

            if (res.type === "input_audio_buffer.speech_started" && playingAudio) {
              const interrupted = playingAudio;
              playingAudio = null;
              interruptedResponses.add(interrupted.responseId);
              closingMarkPending = false;
              if (conn.socket.readyState === WebSocket.OPEN && wsContext.streamSid) {
                conn.socket.send(JSON.stringify({ event: "clear", streamSid: wsContext.streamSid }));
              }
              const audioEndMs = Math.min(Math.floor(interrupted.bytesSent / 8), Math.max(0, latestMediaTimestamp - interrupted.startedAt));
              if (interrupted.itemId && aiWs.readyState === WebSocket.OPEN) {
                aiWs.send(JSON.stringify({ type: "conversation.item.truncate", item_id: interrupted.itemId, content_index: interrupted.contentIndex, audio_end_ms: audioEndMs }));
              }
              console.log("Caller interrupted assistant; cleared queued audio.");
            }

            if (
              res.type ===
                "response.output_audio.delta" &&
              res.delta
            ) {
              if (interruptedResponses.has(res.response_id)) return;
              if (!playingAudio || playingAudio.itemId !== res.item_id) {
                playingAudio = { itemId: res.item_id, responseId: res.response_id, contentIndex: res.content_index ?? 0, startedAt: latestMediaTimestamp, bytesSent: 0 };
              }
              playingAudio.bytesSent += Buffer.byteLength(res.delta, "base64");
              assistantIsSpeaking = true;
              if (res.response_id === closingResponseId) closingAudioSent = true;

              conn.socket.send(
                JSON.stringify({
                  event: "media",
                  streamSid:
                    wsContext.streamSid,
                  media: {
                    // OpenAI already returns base64-encoded PCMU chunks here.
                    // Passing them through directly avoids mangling Twilio media payloads.
                    payload:
                      res.delta,
                  },
                })
              );
            }

            if (
              res.type ===
              "response.output_audio.done"
            ) {
              assistantIsSpeaking = false;
              waitingForTurnToFinish = false;
              if (!interruptedResponses.has(res.response_id) && wsContext.streamSid && conn.socket.readyState === WebSocket.OPEN) {
                conn.socket.send(JSON.stringify({ event: "mark", streamSid: wsContext.streamSid, mark: { name: `audio_done:${res.response_id}` } }));
              }
              console.log(
                "OpenAI response completed."
              );
            }

            if (
              res.type ===
              "conversation.turn.started"
            ) {
              console.log(
                "User started speaking"
              );

              if (
                assistantIsSpeaking &&
                !waitingForTurnToFinish &&
                aiWs.readyState ===
                  WebSocket.OPEN
              ) {
                console.log(
                  "Stopping assistant due to user turn..."
                );

                aiWs.send(
                  JSON.stringify({
                    type: "response.stop",
                  })
                );

                waitingForTurnToFinish = true;
              }
            }

            if (
              res.type ===
              "conversation.turn.stopped"
            ) {
              console.log(
                "User turn ended."
              );

              waitingForTurnToFinish = false;
            }

            if (
              res.type ===
                "response.output_audio_transcript.done" &&
              res.transcript
            ) {
              assistantIsSpeaking = false;
              waitingForTurnToFinish = false;
              console.log(
                `OpenAI said: ${res.transcript}`
              );
            }

            if (
              res.type ===
              "response.function_call_arguments.delta"
            ) {
              if (res.delta) {
                toolCallBuffer += res.delta;
                console.log(
                  "Tool call buffer updated:",
                  toolCallBuffer
                );
              }
            }

            if (
              res.type ===
              "response.function_call_arguments.done"
            ) {
              const toolResult =
                await handleFunctionCall(
                  res,
                  toolCallBuffer,
                  conn,
                  wsContext
                );

              const toolCallId =
                res.call_id ||
                res.item?.call_id ||
                res.function_call?.call_id;

              toolCallBuffer = "";

              if (
                toolCallId &&
                aiWs.readyState ===
                  WebSocket.OPEN
              ) {
                aiWs.send(
                  JSON.stringify({
                    type:
                      "conversation.item.create",
                    item: {
                      type:
                        "function_call_output",
                      call_id:
                        toolCallId,
                      output:
                        JSON.stringify(
                          toolResult.output
                        ),
                    },
                  })
                );
              }

              if (
                toolResult.skipFollowUp
              ) {
                return;
              }

              sendAssistantFollowUp(
                toolResult.responseInstruction,
                toolResult.endCallAfterResponse
              );
            }
          } catch (err) {
            console.error(
              "Error parsing OpenAI message:",
              err
            );
          }
        }
      );

      conn.socket.on("message", (msg) => {
        try {
          const data = JSON.parse(msg);

          if (data.event === "mark" && playingAudio && data.mark?.name === `audio_done:${playingAudio.responseId}`) {
            playingAudio = null;
          }

          if (data.event === "mark" && data.mark?.name === "no_availability_closing_complete" && closingMarkPending) {
            closingMarkPending = false;
            if (wsContext.callSid) {
              twilioClient.calls(wsContext.callSid).update({ status: "completed" })
                .then(() => console.log("Call ended after availability closing."))
                .catch((error) => console.error("Unable to end call after closing:", error.message));
            }
          }

          if (data.event === "start") {
            wsContext.streamSid =
              data.start.streamSid;
            wsContext.callSid =
              data.start.callSid;

            console.log(
              "Twilio stream started:",
              wsContext.streamSid
            );

            const sessionVars =
              callSessions[
                wsContext.callSid
              ];

            if (sessionVars) {
              wsContext.FROM_NUMBER =
                sessionVars.FROM_NUMBER;
              wsContext.TO_NUMBER =
                sessionVars.TO_NUMBER;
            }
          }

          if (
            data.event === "media" &&
            aiWs.readyState ===
              WebSocket.OPEN
          ) {
            latestMediaTimestamp = Number(data.media.timestamp) || latestMediaTimestamp;
            aiWs.send(
              JSON.stringify({
                type:
                  "input_audio_buffer.append",
                audio:
                  data.media.payload,
              })
            );
          }
        } catch (err) {
          console.error(
            "Error handling Twilio WS message:",
            err
          );
        }
      });

      conn.socket.on(
        "close",
        async () => {
          console.log(
            "Twilio WebSocket disconnected."
          );

          if (
            aiWs.readyState ===
            WebSocket.OPEN
          ) {
            aiWs.close();
          }

          wsContext.secondTimer =
            Date.now();

          const durationInSeconds =
            Math.floor(
              (
                wsContext.secondTimer -
                wsContext.firstTimer
              ) / 1000
            );

          if (durationInSeconds < 60) {
            wsContext.durationString =
              `${durationInSeconds} second${durationInSeconds !== 1 ? "s" : ""}`;
          } else {
            const minutes = Math.floor(
              durationInSeconds / 60
            );
            const seconds =
              durationInSeconds % 60;

            wsContext.durationString =
              `${minutes} minute${minutes !== 1 ? "s" : ""}`;

            if (seconds > 0) {
              wsContext.durationString +=
                ` ${seconds} second${seconds !== 1 ? "s" : ""}`;
            }
          }

          await saveCallRecord(wsContext);
          delete callSessions[wsContext.callSid];
        }
      );

      aiWs.on(
        "close",
        (code, reasonBuffer) => {
          const reason =
            reasonBuffer?.toString?.() ||
            "";

          console.log(
            "OpenAI WebSocket closed:",
            {
              code,
              reason,
            }
          );
        }
      );

      aiWs.on("error", (error) =>
        console.error(
          "OpenAI WebSocket error:",
          error
        )
      );
    }
  );

  fastifyInstance.get(
    "/openai/status",
    async (req, reply) => {
      try {
        const response =
          await openai.responses.create({
            model: "gpt-4.1",
            input:
              "Reply with exactly: OpenAI API is working.",
            max_output_tokens: 20,
          });

        return reply.send({
          success: true,
          status: "active",
          message:
            "OpenAI API successfully answered the test question.",
          answer:
            response.output_text?.trim(),
        });
      } catch (error) {
        console.error(
          "OpenAI test failed:",
          error
        );

        return reply
          .code(error?.status || 500)
          .send({
            success: false,
            status:
              error?.status === 401
                ? "invalid_key"
                : error?.status === 429
                  ? "credits_or_rate_limit"
                  : "error",
            message:
              error?.message ||
              "OpenAI API request failed.",
          });
      }
    }
  );
});

async function saveCallRecord(context) {
  try {
    const mongoRecord = {
      TFN: context.FROM_NUMBER || "Null",
      Intent: context.lastToolUsed || "general",
      Industry: "Boating",
      Company: BUSINESS_NAME,
      Script_tag: context.SYSTEM_TAG,
      FAQ_Matched: context.faqMatched,
      FAQ_Escalated: context.faqEscalated,
      Transfer_Reason: context.transferReason || null,
      Appointment_Requested:
        context.appointmentRequested,
      Transfer_Requested:
        context.transferRequested,
      Transfer_Succeeded:
        context.transferSucceeded,
      Duration: context.durationString,
    };

    const result =
      await callsCollection.insertOne(
        mongoRecord
      );

    console.log(
      "MongoDB call record inserted:",
      {
        id: result.insertedId,
        ...mongoRecord,
      }
    );
  } catch (err) {
    console.error(
      "MongoDB insert failed:",
      err.message
    );
  }
}

async function transferLiveCall(
  context,
  conn
) {
  context.transferRequested = true;
  context.lastToolUsed =
    "transfer_to_live_agent";

  if (!LIVE_AGENT_NUMBER) {
    console.error(
      "LIVE_AGENT_NUMBER is not configured."
    );

    return {
      output: {
        transferred: false,
        reason: "missing_configuration",
      },
      responseInstruction:
        "Tell the caller briefly that call transfer is not available right now and ask them to call back shortly.",
      skipFollowUp: false,
    };
  }

  if (!context.callSid) {
    console.error(
      "Cannot transfer call without an active Call SID."
    );

    return {
      output: {
        transferred: false,
        reason: "missing_call_sid",
      },
      responseInstruction:
        "Tell the caller briefly that call transfer is not available right now and ask them to call back shortly.",
      skipFollowUp: false,
    };
  }

  try {
    // Twilio must update the currently active call rather than creating
    // a second outbound call so the live transfer stays on the same call SID.
    await twilioClient
      .calls(context.callSid)
      .update({
        twiml: createTransferTwiml(
          LIVE_AGENT_NUMBER
        ),
      });

    context.transferSucceeded = null;

    console.log(
      "Live agent transfer initiated for call:",
      context.callSid
    );

    setTimeout(() => {
      if (
        conn?.socket?.readyState ===
        WebSocket.OPEN
      ) {
        conn.socket.close();
      }
    }, 1000);

    return {
      output: {
        transferred: true,
        destination:
          LIVE_AGENT_NUMBER,
      },
      responseInstruction: null,
      skipFollowUp: true,
    };
  } catch (error) {
    console.error(
      "Live agent transfer failed:",
      error.message
    );

    return {
      output: {
        transferred: false,
        reason: "transfer_failed",
      },
      responseInstruction:
        "Tell the caller briefly that call transfer is not available right now and ask them to call back shortly.",
      skipFollowUp: false,
    };
  }
}

async function handleFunctionCall(
  res,
  toolCallBuffer,
  conn,
  context
) {
  const functionName =
    res.name ||
    res.function_call?.name;

  const parsed =
    toolCallBuffer?.trim()
      ? JSON.parse(toolCallBuffer)
      : {};

  console.log(
    "Function called:",
    functionName,
    parsed
  );

  if (functionName === "collect_booking_details") {
    const state = context.preBooking;
    const changed = ["service", "name", "phone", "email", "guest_count", "email_declined"]
      .some((key) => Object.hasOwn(parsed, key));
    if (changed) state.confirmed = false;
    if (typeof parsed.service === "string" && parsed.service.trim()) state.service = parsed.service.trim();
    if (typeof parsed.name === "string" && parsed.name.trim()) state.details.name = parsed.name.trim();
    if (typeof parsed.phone === "string" && normalizePhoneValue(parsed.phone)) state.details.phone = normalizePhoneValue(parsed.phone);
    if (Number.isInteger(parsed.guest_count) && parsed.guest_count > 0) state.details.guestCount = parsed.guest_count;
    if (typeof parsed.email === "string" && extractEmailFromRequest(parsed.email)) {
      state.details.email = extractEmailFromRequest(parsed.email);
      state.emailAsked = true;
    }
    if (parsed.email_declined === true) {
      delete state.details.email;
      state.emailAsked = true;
    }
    const missing = [];
    if (!state.service) missing.push("craft or service");
    if (!state.details.name) missing.push("full name");
    if (!state.details.phone) missing.push("preferred contact phone number");
    if (!state.details.guestCount) missing.push("number of guests");
    if (!state.emailAsked) missing.push("optional email address");
    if (!missing.length && parsed.confirmed === true && !changed) state.confirmed = true;
    return {
      output: { status: state.confirmed ? "details_confirmed" : missing.length ? "collecting_details" : "awaiting_details_confirmation", details: state.details, service: state.service, email_declined: state.emailAsked && !state.details.email, missing },
      responseInstruction: state.confirmed
        ? 'Say exactly: "Thank you for confirming. What date and time would you like?" Do not check availability until they answer.'
        : missing.length
          ? `Gently ask for the next missing detail only: ${missing[0]}. The email is optional. Never say the booking is confirmed.`
          : "Naturally read back the craft, guest count, name, phone number, and email if provided, or briefly acknowledge that the caller chose not to give one. Speak in conversational sentences, not a list or field labels. Ask if everything is correct. If anything is corrected, update it and read back again. Do not check availability yet.",
      skipFollowUp: false,
    };
  }

  if (
    functionName ===
    "request_appointment"
  ) {
    context.appointmentRequested = true;
    context.lastToolUsed =
      "request_appointment";

    console.log(
      "Appointment requested."
    );

    try {
      return await handleAppointmentRequest(
        parsed,
        context
      );
    } catch (error) {
      console.error(
        "Appointment lookup failed:",
        error.message
      );

      return {
        output: {
          status: "appointment_lookup_failed",
          message: error.message,
        },
        responseInstruction:
          "Tell the caller briefly that you cannot check appointment availability right now and ask them to call back shortly. Do not add any extra closing phrase.",
        skipFollowUp: false,
      };
    }
  }

  if (
    functionName ===
    "transfer_to_live_agent"
  ) {
    if (parsed.caller_confirmed !== true) {
      return {
        output: { transferred: false, reason: "caller_confirmation_required" },
        responseInstruction: "Explain gently that a colleague can help answer accurately, and ask whether the caller would like to be connected. Transfer only after they explicitly agree.",
        skipFollowUp: false,
      };
    }
    context.transferReason = parsed.reason || "unspecified";
    if (context.transferReason === "faq_unavailable") context.faqEscalated = true;
    console.log(
      "Transfer requested."
    );

    return transferLiveCall(
      context,
      conn,
      parsed.reason
    );
  }

  return {
    output: {
      status: "unhandled_tool",
      name: functionName,
    },
    responseInstruction:
      "Tell the caller briefly that you are sorry and ask how else you can help.",
    skipFollowUp: false,
  };
}

const startServer = async () => {
  try {
    await connectMongoDB();

    const address =
      await fastify.listen({
        host: "0.0.0.0",
        port: PORT,
      });

    console.log(
      `Server ready at ${address}`
    );
  } catch (err) {
    console.error(
      "Server failed to start:",
      err
    );

    await mongoClient
      .close()
      .catch(() => {});

    process.exit(1);
  }
};

startServer();
