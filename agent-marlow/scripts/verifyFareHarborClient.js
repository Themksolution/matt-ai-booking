import dotenv from "dotenv";
import {
  getFareharborApiConfig,
  getFareharborItems,
  getFareharborAvailability,
} from "../services/fareHarborClient.js";

dotenv.config();

const formatDate = (date) =>
  date.toISOString().slice(0, 10);

const addDays = (date, days) => {
  const nextDate = new Date(date);
  nextDate.setUTCDate(
    nextDate.getUTCDate() + days
  );
  return nextDate;
};

const today = new Date();
const defaultStartDate =
  process.argv[3] || formatDate(today);
const defaultEndDate =
  process.argv[4] ||
  formatDate(addDays(today, 6));
const requestedItemId =
  process.argv[2] || "";

const config =
  getFareharborApiConfig();

if (config.missingEnvVars.length) {
  console.error(
    `Missing required FareHarbor API environment variables: ${config.missingEnvVars.join(
      ", "
    )}`
  );
  process.exit(1);
}

console.log(
  `FareHarbor company shortname: ${config.shortname}`
);
console.log(
  "Endpoint: GET /companies/<shortname>/items/"
);

try {
  const items =
    await getFareharborItems({
      requireFutureAvailabilities: true,
    });

  console.log(
    `Authentication succeeded. Retrieved ${items.length} items.`
  );

  if (!items.length) {
    console.log(
      "No FareHarbor items were returned, so availability could not be tested."
    );
    process.exit(0);
  }

  let itemToCheck = null;

  if (requestedItemId) {
    itemToCheck =
      items.find(
        (item) =>
          String(item.id) ===
          String(requestedItemId)
      ) || {
        id: requestedItemId,
        name: "(not found in items list)",
      };
  }

  const itemCandidates = itemToCheck
    ? [itemToCheck]
    : items.slice(0, 10);

  let availabilities = [];

  console.log(
    "Endpoint: GET /companies/<shortname>/items/<item.pk>/minimal/availabilities/date-range/<start-date>/<end-date>/"
  );

  for (const item of itemCandidates) {
    itemToCheck = item;
    availabilities =
      await getFareharborAvailability({
        itemId: item.id,
        startDate: defaultStartDate,
        endDate: defaultEndDate,
      });

    if (availabilities.length) {
      break;
    }
  }

  console.log(
    JSON.stringify(
      {
        itemSample: items[0],
        checkedItem: itemToCheck,
        availabilityWindow: {
          startDate: defaultStartDate,
          endDate: defaultEndDate,
        },
        availabilityCount:
          availabilities.length,
        availabilitySample:
          availabilities[0] || null,
        preservedItemPk:
          items[0]?.id ?? null,
        preservedAvailabilityPk:
          availabilities[0]
            ?.availabilityId ?? null,
      },
      null,
      2
    )
  );

  if (!availabilities.length) {
    console.log(
      "Authentication and item retrieval succeeded, but no availabilities were returned in the requested window."
    );
    process.exit(2);
  }
} catch (error) {
  console.error(
    "FareHarbor verification failed:"
  );
  console.error(error.message);
  process.exit(1);
}
