import dotenv from "dotenv";

dotenv.config();

const DEFAULT_FAREHARBOR_BASE_URL =
  "https://fareharbor.com/api/external/v1/";
const DEFAULT_FAREHARBOR_TIMEOUT_MS =
  Number(
    process.env.FAREHARBOR_REQUEST_TIMEOUT_MS ||
      15000
  );

const trimTrailingSlash = (value = "") =>
  value.replace(/\/+$/, "");

const getBaseUrl = () =>
  trimTrailingSlash(
    process.env.FAREHARBOR_BASE_URL ||
      DEFAULT_FAREHARBOR_BASE_URL
  );

export const getFareharborApiConfig = () => {
  const shortname =
    process.env.FAREHARBOR_SHORTNAME?.trim() ||
    "";
  const appKey =
    process.env.FAREHARBOR_APP_KEY?.trim() ||
    "";
  const userKey =
    process.env.FAREHARBOR_USER_KEY?.trim() ||
    "";
  const missingEnvVars = [
    ["FAREHARBOR_SHORTNAME", shortname],
    ["FAREHARBOR_APP_KEY", appKey],
    ["FAREHARBOR_USER_KEY", userKey],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);

  return {
    baseUrl: getBaseUrl(),
    shortname,
    appKey,
    userKey,
    timeoutMs:
      DEFAULT_FAREHARBOR_TIMEOUT_MS,
    missingEnvVars,
  };
};

export const assertFareharborApiConfig =
  () => {
    const config = getFareharborApiConfig();

    if (config.missingEnvVars.length) {
      const error = new Error(
        `Missing FareHarbor API environment variables: ${config.missingEnvVars.join(
          ", "
        )}`
      );
      error.code =
        "FAREHARBOR_CONFIG_MISSING";
      error.missingEnvVars =
        config.missingEnvVars;
      throw error;
    }

    return config;
  };

const buildFareharborUrl = (
  path,
  searchParams
) => {
  const url = new URL(
    path.replace(/^\//, ""),
    `${getBaseUrl()}/`
  );

  if (searchParams) {
    for (const [key, value] of Object.entries(
      searchParams
    )) {
      if (
        value !== undefined &&
        value !== null &&
        value !== ""
      ) {
        url.searchParams.set(key, value);
      }
    }
  }

  return url;
};

const parseFareharborResponse = async (
  response
) => {
  const responseText =
    await response.text();

  if (!responseText) {
    return null;
  }

  try {
    return JSON.parse(responseText);
  } catch {
    return responseText;
  }
};

const buildFareharborError = (
  response,
  responseData,
  path
) => {
  const apiMessage =
    typeof responseData === "string"
      ? responseData
      : responseData?.error ||
        responseData?.message ||
        responseData?.detail ||
        responseData?.code;

  const error = new Error(
    `FareHarbor API request failed with status ${response.status} for ${path}${apiMessage ? `: ${apiMessage}` : ""}`
  );
  error.code =
    "FAREHARBOR_API_REQUEST_FAILED";
  error.status = response.status;
  error.path = path;
  error.responseData = responseData;
  return error;
};

const fetchWithTimeout = async (
  url,
  options,
  timeoutMs
) => {
  const controller =
    new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } catch (error) {
    if (error.name === "AbortError") {
      const timeoutError = new Error(
        `FareHarbor API request timed out after ${timeoutMs}ms`
      );
      timeoutError.code =
        "FAREHARBOR_API_TIMEOUT";
      throw timeoutError;
    }

    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
};

export const fareharborRequest = async (
  path,
  {
    method = "GET",
    searchParams,
    body,
    headers = {},
  } = {}
) => {
  const config =
    assertFareharborApiConfig();
  const url = buildFareharborUrl(
    path,
    searchParams
  );
  const response =
    await fetchWithTimeout(
      url,
      {
        method,
        headers: {
          Accept: "application/json",
          ...(body
            ? {
                "Content-Type":
                  "application/json",
              }
            : {}),
          "X-FareHarbor-API-App":
            config.appKey,
          "X-FareHarbor-API-User":
            config.userKey,
          ...headers,
        },
        body:
          body === undefined
            ? undefined
            : JSON.stringify(body),
      },
      config.timeoutMs
    );
  const responseData =
    await parseFareharborResponse(
      response
    );

  if (!response.ok) {
    throw buildFareharborError(
      response,
      responseData,
      path
    );
  }

  return responseData;
};

export const normalizeFareharborItem = (
  item = {}
) => ({
  id: item.pk ?? null,
  name: item.name || "",
  raw: item,
});

export const getFareharborItems =
  async ({
    requireFutureAvailabilities,
    detailed,
    optimized,
  } = {}) => {
    const { shortname } =
      assertFareharborApiConfig();
    const response =
      await fareharborRequest(
        `/companies/${shortname}/items/`,
        {
          searchParams: {
            require_future_availabilities:
              typeof requireFutureAvailabilities ===
              "boolean"
                ? requireFutureAvailabilities
                  ? "yes"
                  : "no"
                : undefined,
            detailed:
              typeof detailed ===
              "boolean"
                ? detailed
                  ? "yes"
                  : "no"
                : undefined,
            optimized:
              typeof optimized ===
              "boolean"
                ? optimized
                  ? "yes"
                  : "no"
                : undefined,
          },
        }
      );

    return (
      response?.items || []
    ).map(normalizeFareharborItem);
  };

const isIsoDate = (value = "") =>
  /^\d{4}-\d{2}-\d{2}$/.test(value);

const getDateRangeLengthDays = (
  startDate,
  endDate
) => {
  const start = new Date(
    `${startDate}T00:00:00Z`
  );
  const end = new Date(
    `${endDate}T00:00:00Z`
  );

  return (
    Math.round(
      (end.getTime() - start.getTime()) /
        (24 * 60 * 60 * 1000)
    ) + 1
  );
};

export const normalizeFareharborAvailability =
  (
    availability = {},
    itemId
  ) => ({
    availabilityId:
      availability.pk ?? null,
    itemId,
    start:
      availability.start_at || null,
    end: availability.end_at || null,
    capacity:
      availability.capacity ?? null,
    customerTypeRates:
      availability.customer_type_rates ||
      [],
    minimumPartySize:
      availability.minimum_party_size ??
      null,
    maximumPartySize:
      availability.maximum_party_size ??
      null,
    onlineBookingStatus:
      availability.online_booking_status ||
      null,
    raw: availability,
  });

export const normalizeFareharborCustomFieldInstance =
  (instance = {}) => ({
    instanceId: instance.pk ?? null,
    customFieldId:
      instance.custom_field?.pk ?? null,
    name:
      instance.custom_field?.name ||
      instance.custom_field?.title ||
      "",
    type:
      instance.custom_field?.type || "",
    isRequired: Boolean(
      instance.custom_field?.is_required
    ),
    description:
      instance.custom_field?.description ||
      "",
    bookingNotes:
      instance.custom_field
        ?.booking_notes || "",
    modifierKind:
      instance.custom_field
        ?.modifier_kind || null,
    modifierType:
      instance.custom_field
        ?.modifier_type || null,
    offset:
      instance.custom_field?.offset ?? null,
    percentage:
      instance.custom_field?.percentage ??
      null,
    isAlwaysPerCustomer:
      instance.custom_field
        ?.is_always_per_customer ?? null,
    isTaxable:
      instance.custom_field
        ?.is_taxable ?? null,
    extendedOptions: (
      instance.custom_field
        ?.extended_options || []
    ).map((option) => ({
      id: option.pk ?? null,
      name: option.name || "",
      description:
        option.description || "",
      offset: option.offset ?? null,
      percentage:
        option.percentage ?? null,
      modifierKind:
        option.modifier_kind || null,
      modifierType:
        option.modifier_type || null,
      isAlwaysPerCustomer:
        option.is_always_per_customer ??
        null,
      isTaxable:
        option.is_taxable ?? null,
    })),
  });

export const normalizeFareharborCustomerTypeRate =
  (rate = {}) => {
    const customerType =
      rate.customer_type || {};
    const customerPrototype =
      rate.customer_prototype ||
      customerType.customer_prototype ||
      {};

    return {
      id: rate.pk ?? null,
      customerTypeId:
        customerType.pk ?? null,
      customerPrototypeId:
        customerPrototype.pk ?? null,
      name:
        customerType.singular ||
        customerPrototype.display_name ||
        "",
      singular:
        customerType.singular || "",
      plural:
        customerType.plural || "",
      note: customerType.note || "",
      rate:
        rate.total ??
        customerPrototype.total ??
        null,
      rateIncludingTax:
        rate.total_including_tax ??
        customerPrototype.total_including_tax ??
        null,
      capacity:
        rate.capacity ?? null,
      minimumPartySize:
        rate.minimum_party_size ?? null,
      maximumPartySize:
        rate.maximum_party_size ?? null,
      isExclusive: Boolean(
        rate.is_exclusive
      ),
      customFieldInstances: (
        rate.custom_field_instances || []
      ).map(
        normalizeFareharborCustomFieldInstance
      ),
    };
  };

export const normalizeFareharborAvailabilityDetails =
  (availability = {}) => ({
    availabilityId:
      availability.pk ?? null,
    itemId:
      availability.item?.pk ?? null,
    itemName:
      availability.item?.name || "",
    headline:
      availability.headline || "",
    start:
      availability.start_at || null,
    end: availability.end_at || null,
    capacity:
      availability.capacity ?? null,
    minimumPartySize:
      availability.minimum_party_size ?? null,
    maximumPartySize:
      availability.maximum_party_size ??
      null,
    onlineBookingStatus:
      availability.online_booking_status ||
      null,
    customerTypeRates: (
      availability.customer_type_rates ||
      []
    ).map(
      normalizeFareharborCustomerTypeRate
    ),
    bookingCustomFieldInstances: (
      availability.custom_field_instances ||
      []
    ).map(
      normalizeFareharborCustomFieldInstance
    ),
    raw: availability,
  });

export const getFareharborAvailability =
  async ({
    itemId,
    startDate,
    endDate,
    detailed = true,
  }) => {
    const { shortname } =
      assertFareharborApiConfig();

    if (
      itemId === undefined ||
      itemId === null ||
      itemId === ""
    ) {
      throw new Error(
        "FareHarbor availability lookup requires itemId"
      );
    }

    if (
      !isIsoDate(startDate) ||
      !isIsoDate(endDate)
    ) {
      throw new Error(
        "FareHarbor availability lookup requires startDate and endDate in YYYY-MM-DD format"
      );
    }

    if (endDate < startDate) {
      throw new Error(
        "FareHarbor availability lookup requires endDate to be on or after startDate"
      );
    }

    if (
      getDateRangeLengthDays(
        startDate,
        endDate
      ) > 7
    ) {
      throw new Error(
        "FareHarbor minimal availability date ranges cannot exceed 7 days"
      );
    }

    const path =
      startDate === endDate
        ? `/companies/${shortname}/items/${itemId}/minimal/availabilities/date/${startDate}/`
        : `/companies/${shortname}/items/${itemId}/minimal/availabilities/date-range/${startDate}/${endDate}/`;
    const response =
      await fareharborRequest(path, {
        searchParams: {
          detailed: detailed
            ? "yes"
            : undefined,
        },
      });

    return (
      response?.availabilities || []
    ).map((availability) =>
      normalizeFareharborAvailability(
        availability,
        itemId
      )
    );
  };

export const getFareharborAvailabilityDetails =
  async ({
    availabilityId,
    detailed = true,
  }) => {
    const { shortname } =
      assertFareharborApiConfig();

    if (
      availabilityId === undefined ||
      availabilityId === null ||
      availabilityId === ""
    ) {
      throw new Error(
        "FareHarbor availability details lookup requires availabilityId"
      );
    }

    const response =
      await fareharborRequest(
        `/companies/${shortname}/availabilities/${availabilityId}/`,
        {
          searchParams: {
            detailed: detailed
              ? "yes"
              : undefined,
          },
        }
      );

    return normalizeFareharborAvailabilityDetails(
      response?.availability || {}
    );
  };

const buildFareharborContactPayload =
  (customerDetails = {}) => {
    const contact =
      customerDetails.contact || {};

    return {
      name:
        contact.name ||
        customerDetails.name ||
        undefined,
      phone:
        contact.phone ||
        customerDetails.phone ||
        undefined,
      phone_country:
        contact.phoneCountry ||
        customerDetails.phoneCountry ||
        undefined,
      email:
        contact.email ||
        customerDetails.email ||
        undefined,
    };
  };

const expandCustomerSelections =
  (customerDetails = {}) => {
    const customerCustomFieldValues =
      Array.isArray(
        customerDetails.customerCustomFieldValues
      )
        ? customerDetails.customerCustomFieldValues
        : [];

    if (
      Array.isArray(customerDetails.customers)
    ) {
      return customerDetails.customers.map(
        (customer) => ({
          customer_type_rate:
            customer.customerTypeRateId ??
            customer.customer_type_rate ??
            null,
          custom_field_values:
            customer.customFieldValues ||
            customer.custom_field_values ||
            customerCustomFieldValues
              .filter(
                (value) =>
                  String(
                    value.customerTypeRateId
                  ) ===
                  String(
                    customer.customerTypeRateId ??
                      customer.customer_type_rate
                  )
              )
              .map((value) => ({
                custom_field:
                  value.custom_field,
                value: value.value,
              })) ||
            undefined,
        })
      );
    }

    if (
      !Array.isArray(
        customerDetails.customerSelections
      )
    ) {
      return [];
    }

    return customerDetails.customerSelections.flatMap(
      (selection) => {
        const quantity = Number(
          selection.quantity || 0
        );

        if (
          !selection.customerTypeRateId ||
          quantity <= 0
        ) {
          return [];
        }

        return Array.from(
          { length: quantity },
          () => ({
            customer_type_rate:
              selection.customerTypeRateId,
            custom_field_values:
              selection.customFieldValues ||
              customerCustomFieldValues
                .filter(
                  (value) =>
                    String(
                      value.customerTypeRateId
                    ) ===
                    String(
                      selection.customerTypeRateId
                    )
                )
                .map((value) => ({
                  custom_field:
                    value.custom_field,
                  value: value.value,
                })) ||
              undefined,
          })
        );
      }
    );
  };

const parseValidationFieldHints = (
  code = "",
  errorMessage = ""
) => {
  const normalizedError =
    errorMessage.toLowerCase();
  const fieldHints = [];

  if (
    /\bcontact\b/.test(normalizedError) ||
    code === "contact-error"
  ) {
    if (
      /\bname\b/.test(normalizedError)
    ) {
      fieldHints.push("name");
    }

    if (
      /\bphone\b/.test(normalizedError)
    ) {
      fieldHints.push("phone");
    }

    if (
      /\bemail\b/.test(normalizedError)
    ) {
      fieldHints.push("email");
    }
  }

  if (
    /\bcustomer type\b/.test(
      normalizedError
    ) ||
    code ===
      "customer-type-rates-invalid"
  ) {
    fieldHints.push(
      "customerSelections"
    );
  }

  if (
    /\bcustom field\b/.test(
      normalizedError
    ) ||
    /custom-field/i.test(code)
  ) {
    fieldHints.push("customField");
  }

  if (
    /\brequired\b/.test(
      normalizedError
    ) &&
    !fieldHints.length
  ) {
    fieldHints.push(
      "missing_required_information"
    );
  }

  return Array.from(
    new Set(fieldHints)
  );
};

const normalizeFareharborValidationReason =
  (response = {}) => {
    const code =
      response.code ||
      response.responseData?.code ||
      "";
    const error = (
      response.error ||
      response.message ||
      response.responseData?.error ||
      response.responseData?.message ||
      ""
    ).toLowerCase();

    if (
      code === "bookability-error" &&
      /availability|capacity|exclusive|customer type/.test(
        error
      )
    ) {
      return "slot_unavailable";
    }

    if (
      code === "contact-error" ||
      code ===
        "customer-type-rates-invalid" ||
      /required|invalid|contact|customer type|custom field/.test(
        error
      )
    ) {
      return "invalid_customer_information";
    }

    return code || "validation_failed";
  };

const buildValidationFailureResult = (
  response = {}
) => {
  const code =
    response.code || null;
  const error =
    response.error ||
    response.message ||
    null;

  return {
    valid: false,
    reason:
      normalizeFareharborValidationReason(
        response
      ),
    code,
    price: {
      invoice: null,
      subtotal: null,
      taxes: null,
      total: null,
    },
    fieldHints:
      parseValidationFieldHints(
        code || "",
        error || ""
      ),
    details: response,
  };
};

export const validateFareharborBooking =
  async ({
    availabilityId,
    customerDetails = {},
  }) => {
    const { shortname } =
      assertFareharborApiConfig();

    if (
      availabilityId === undefined ||
      availabilityId === null ||
      availabilityId === ""
    ) {
      throw new Error(
        "FareHarbor booking validation requires availabilityId"
      );
    }

    const payload =
      buildFareharborBookingPayload(
        customerDetails
      );

    try {
      const response =
        await fareharborRequest(
          `/companies/${shortname}/availabilities/${availabilityId}/bookings/validate/`,
          {
            method: "POST",
            body: payload,
          }
        );

      if (!response?.is_bookable) {
        return buildValidationFailureResult(
          response
        );
      }

      return {
        valid: true,
        reason: null,
        code: response?.code || null,
        price: {
          invoice:
            response?.invoice_price ??
            null,
          subtotal:
            response?.receipt_subtotal ??
            null,
          taxes:
            response?.receipt_taxes ??
            null,
          total:
            response?.receipt_total ??
            null,
        },
        fieldHints: [],
        details: response,
      };
    } catch (error) {
      if (
        error.code ===
        "FAREHARBOR_API_REQUEST_FAILED"
      ) {
        return buildValidationFailureResult({
          code:
            error.responseData?.code ||
            error.code,
          error:
            error.responseData?.error ||
            error.responseData?.message ||
            error.message,
          responseData:
            error.responseData || null,
        });
      }

      throw error;
    }
  };

const buildFareharborBookingPayload =
  (customerDetails = {}) => {
    const payload = {
      contact:
        buildFareharborContactPayload(
          customerDetails
        ),
      customers:
        expandCustomerSelections(
          customerDetails
        ),
    };

    if (
      Array.isArray(
        customerDetails.bookingCustomFieldValues
      ) &&
      customerDetails.bookingCustomFieldValues
        .length
    ) {
      payload.custom_field_values =
        customerDetails.bookingCustomFieldValues;
    }

    if (customerDetails.note) {
      payload.note =
        customerDetails.note;
    }

    if (customerDetails.externalId) {
      payload.external_id =
        customerDetails.externalId;
    }

    if (
      customerDetails.voucherNumber
    ) {
      payload.voucher_number =
        customerDetails.voucherNumber;
    }

    return payload;
  };

const buildFareharborBookingFailureResult =
  (response = {}) => {
    const validationLikeResult =
      buildValidationFailureResult(
        response
      );

    return {
      created: false,
      valid: false,
      reason:
        validationLikeResult.reason,
      code:
        validationLikeResult.code,
      price:
        validationLikeResult.price,
      fieldHints:
        validationLikeResult.fieldHints,
      details:
        validationLikeResult.details,
      bookingId: null,
      bookingUuid: null,
    };
  };

export const createFareharborBooking =
  async ({
    availabilityId,
    customerDetails = {},
  }) => {
    const { shortname } =
      assertFareharborApiConfig();

    if (
      availabilityId === undefined ||
      availabilityId === null ||
      availabilityId === ""
    ) {
      throw new Error(
        "FareHarbor booking creation requires availabilityId"
      );
    }

    const payload =
      buildFareharborBookingPayload(
        customerDetails
      );

    try {
      const response =
        await fareharborRequest(
          `/companies/${shortname}/availabilities/${availabilityId}/bookings/`,
          {
            method: "POST",
            body: payload,
          }
        );
      const booking =
        response?.booking || {};

      return {
        created: true,
        valid: true,
        reason: null,
        code: null,
        bookingId:
          booking.pk ?? null,
        bookingUuid:
          booking.uuid || null,
        confirmationUrl:
          booking.confirmation_url ||
          null,
        price: {
          invoice:
            booking.invoice_price ??
            null,
          total:
            booking.total ?? null,
        },
        details: response,
        booking,
      };
    } catch (error) {
      if (
        error.code ===
        "FAREHARBOR_API_REQUEST_FAILED"
      ) {
        return buildFareharborBookingFailureResult({
          code:
            error.responseData?.code ||
            error.code,
          error:
            error.responseData?.error ||
            error.responseData?.message ||
            error.message,
          responseData:
            error.responseData || null,
        });
      }

      throw error;
    }
  };
