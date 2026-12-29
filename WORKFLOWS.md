# Workflows Documentation & Flow Diagrams

This document describes the durable checkout, payment, fulfillment, and order status workflows located in [`src/workflows/`](../src/workflows/), along with the API routes that start and resume them.

---

## Overview & Reference Tables

### Workflows

| Workflow                           | Source File                                                                           | Purpose                                                                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `executeDurableCheckoutWorkflow`   | [`src/workflows/checkout-workflow.ts`](../src/workflows/checkout-workflow.ts)         | Main checkout orchestration: reserves stock, awaits/processes payment, creates the order and documents, and starts or awaits fulfillment. |
| `executeOrderFulfillmentWorkflow`  | [`src/workflows/checkout-workflow.ts`](../src/workflows/checkout-workflow.ts)         | Detached fulfillment workflow wrapping `runOrderFulfillmentLoop` to listen on `orderFulfillmentHook` with an optional expiry deadline.    |
| `executeOrderStatusUpdateWorkflow` | [`src/workflows/order-status-workflow.ts`](../src/workflows/order-status-workflow.ts) | Single-step fallback workflow that applies an order status update when no active fulfillment hook is available to resume.                 |

### Workflow Steps (`src/workflows/steps/`)

| Step                            | Source File                                                                               | Responsibility                                                                                                                                                                                                                                                   |
| ------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reserveInventoryStep`          | [`reserve-inventory.ts`](../src/workflows/steps/reserve-inventory.ts)                     | Parses TTL duration and reserves variant stock atomically via `reserveVariantStock`.                                                                                                                                                                             |
| `pollPaynowUntilTerminalStep`   | [`poll-paynow-until-terminal.ts`](../src/workflows/steps/poll-paynow-until-terminal.ts)   | Polls Paynow via `pollPaynowTransaction` every `5000ms` until `paid` or `failed`.                                                                                                                                                                                |
| `processPaymentTransactionStep` | [`process-payment-transaction.ts`](../src/workflows/steps/process-payment-transaction.ts) | Formats payment metadata and resolves `PAID`, `FAILED`, or `PENDING` payment status based on `paymentOption` and authorization outcome.                                                                                                                          |
| `createOrderAndDocumentsStep`   | [`create-order-and-documents.ts`](../src/workflows/steps/create-order-and-documents.ts)   | Optionally submits ZIMRA FDMS fiscal receipt (if `PAID`), generates Invoice PDF / Receipt PDF / HTML Email via ComposeIt in parallel, sends customer email via Resend, persists the `orders` document (`CONFIRMED`), notifies admin, and clears the user's cart. |
| `commitOrderStockStep`          | [`commit-order-stock.ts`](../src/workflows/steps/commit-order-stock.ts)                   | Permanently commits reserved stock via `commitVariantStock`.                                                                                                                                                                                                     |
| `releaseReservedStockStep`      | [`release-reserved-stock.ts`](../src/workflows/steps/release-reserved-stock.ts)           | Releases reserved (or post-commit) stock back to inventory via `releaseVariantStock`.                                                                                                                                                                            |
| `applyOrderStatusStep`          | [`apply-order-status.ts`](../src/workflows/steps/apply-order-status.ts)                   | Updates payment/order status, optionally commits or releases stock, renders and sends a status update email via ComposeIt/Resend, and appends to `statusTimeline`.                                                                                               |

### Hooks & Timeout Defaults

Configured in [`src/workflows/types.ts`](../src/workflows/types.ts) and [`src/workflows/checkout-workflow.ts`](../src/workflows/checkout-workflow.ts):

| Resource                  | Token / Env Variable                 | Default | Notes                                                                                                     |
| ------------------------- | ------------------------------------ | ------- | --------------------------------------------------------------------------------------------------------- |
| `orderPaymentHook`        | `order-payment:${orderId}`           | —       | Resumed by Paynow webhook or status polling endpoint on terminal payment state.                           |
| `orderFulfillmentHook`    | `order-fulfillment:${orderId}`       | —       | Resumed by `PATCH /api/storefront/orders` to advance or cancel an active order.                           |
| Payment wait timeout      | `WORKFLOW_PAYMENT_WAIT_TIMEOUT`      | `5m`    | Used for `paymentWaitTimeout` and prepaid reservation TTL (`30m` fallback TTL in `checkout-workflow.ts`). |
| Pay on collection timeout | `WORKFLOW_PAY_ON_COLLECTION_TIMEOUT` | `8h`    | Initial reservation TTL and fulfillment deadline for `pay_on_collection`.                                 |
| Pay on delivery timeout   | `WORKFLOW_PAY_ON_DELIVERY_TIMEOUT`   | `24h`   | Initial reservation TTL and fulfillment deadline for `pay_on_delivery`.                                   |

> **Note:** `README.md` currently mentions `30m` as the default for `WORKFLOW_PAYMENT_WAIT_TIMEOUT`, whereas `src/workflows/types.ts` defaults to `'5m'` (with `30 * 60 * 1000` ms used as `fallbackTtlMs` if duration parsing falls back for prepaid options).

---

## 1. High-Level Architecture & API Triggers

The workflows are triggered and resumed by four Next.js App Router API routes:

- [`POST /api/checkout`](<../src/app/(frontend)/api/checkout/route.ts>)
- [`POST /api/gateways/paynow/update`](<../src/app/(frontend)/api/gateways/paynow/update/route.ts>)
- [`POST /api/gateways/paynow/status`](<../src/app/(frontend)/api/gateways/paynow/status/route.ts>)
- [`PATCH /api/storefront/orders`](<../src/app/(frontend)/api/storefront/orders/route.ts>)

```mermaid
flowchart TD
    CheckoutAPI["POST /api/checkout"] --> AuthCheck["Verify Neon Auth session and cart items"]
    AuthCheck --> IsPaynowInit{"requiresCardNow and provider includes paynow"}
    IsPaynowInit -->|"Yes"| InitPaynow["initiatePaynowPayment()"]
    InitPaynow --> InitOK{"initResult.success and pollUrl"}
    InitOK -->|"No"| Ret402["Return 402 Payment Required"]
    InitOK -->|"Yes"| StartWF["start(executeDurableCheckoutWorkflow)"]
    StartWF --> Ret202["Return 202 with pollUrl and instructions"]
    IsPaynowInit -->|"No"| StartWFDirect["start(executeDurableCheckoutWorkflow)"]
    StartWFDirect --> Ret200Pending["Return 200 with pendingPayment true and orderId"]

    StartWF --> DurableWF["executeDurableCheckoutWorkflow"]
    StartWFDirect --> DurableWF

    PaynowWebhook["POST /api/gateways/paynow/update"] --> VerifySig["parsePaynowStatusUpdate (SHA-512 check)"]
    VerifySig --> WebhookTerm{"paid or failed"}
    WebhookTerm -->|"Yes"| ResumePayHook["orderPaymentHook.resume('order-payment:orderId')"]

    PaynowStatus["POST /api/gateways/paynow/status"] --> StatusAuth["Verify Neon Auth session"]
    StatusAuth --> PollOnce["pollPaynowTransaction(pollUrl)"]
    PollOnce --> PollTerm{"paid or failed"}
    PollTerm -->|"Yes"| ResumePayHook

    ResumePayHook -.->|"Resumes waiting hook"| DurableWF

    DurableWF --> WaitFlag{"input.waitForFulfillment"}
    WaitFlag -->|"true"| InlineLoop["Await runOrderFulfillmentLoop inline"]
    WaitFlag -->|"false"| StartFulfill["start(executeOrderFulfillmentWorkflow)"]

    OrdersPatch["PATCH /api/storefront/orders"] --> OrderGuards["Auth, role, ownership, and status guards"]
    OrderGuards --> TryResume["Try orderFulfillmentHook.resume('order-fulfillment:orderId')"]
    TryResume -.->|"Resumes active loop"| InlineLoop
    TryResume -.->|"Resumes active loop"| StartFulfill
    TryResume -->|"Success"| RetResumed["Return resumed: 'fulfillment'"]
    TryResume -->|"Throws (no active hook)"| FallbackWF["start(executeOrderStatusUpdateWorkflow)"]
```

---

## 2. Durable Checkout Workflow (`executeDurableCheckoutWorkflow`)

Defined in [`src/workflows/checkout-workflow.ts`](../src/workflows/checkout-workflow.ts). Coordinates stock reservation, payment waiting/processing, document creation, email dispatch, and fulfillment handoff.

```mermaid
flowchart TD
    Start(["Start executeDurableCheckoutWorkflow"]) --> ResolveMeta["Resolve orderId, invoiceNumber, receiptNumber, reservationKey, paymentOption, and initialReservationTtl"]
    ResolveMeta --> Reserve["Step: reserveInventoryStep (8h collection, 24h delivery, 5m prepaid)"]
    Reserve --> ReserveOK{"reservationOutcome.success"}
    ReserveOK -->|"No"| Ret409["Return 409 Conflict (stockReleased: false)"]

    ReserveOK -->|"Yes"| CalcTotals["Calculate delivery fee and order totals in integer cents"]
    CalcTotals --> ReqPayFirst{"requiresCardNow and provider includes paynow"}

    ReqPayFirst -->|"Yes"| CreateHook["Create orderPaymentHook ('order-payment:orderId')"]
    CreateHook --> Race["Promise.race: orderPaymentHook vs pollPaynowUntilTerminalStep (5s, if pollUrl) vs sleep(paymentWaitTimeout)"]
    Race --> AbortPoll["Abort poll controller in finally block"]
    AbortPoll --> DidTimeout{"paymentRace.timedOut"}
    DidTimeout -->|"Yes"| ReleaseTimeout["Step: releaseReservedStockStep"]
    ReleaseTimeout --> Ret408["Return 408 Timeout (stockReleased: true)"]
    DidTimeout -->|"No"| ProcessRacePay["Step: processPaymentTransactionStep (with race payload)"]

    ReqPayFirst -->|"No"| ProcessDirectPay["Step: processPaymentTransactionStep (card or pay-later PENDING)"]

    ProcessRacePay --> PayOK{"authorized and paymentStatus != FAILED"}
    ProcessDirectPay --> PayOK
    PayOK -->|"No"| ReleasePayFail["Step: releaseReservedStockStep"]
    ReleasePayFail --> Ret402["Return 402 Payment Required (stockReleased: true)"]

    PayOK -->|"Yes"| SetFulfillTimeout["Set fulfillmentTimeout: 8h (pay_on_collection), 24h (pay_on_delivery), or undefined"]
    SetFulfillTimeout --> TryCommit["try: Step createOrderAndDocumentsStep"]
    TryCommit --> ZIMRA["If PAID and configured: ZIMRA FDMS fiscal receipt (non-fatal on error)"]
    ZIMRA --> Compose["Parallel ComposeIt: Invoice PDF, Receipt PDF, and HTML Email"]
    Compose --> EmailOrder["Send customer email via Resend and create Payload order (CONFIRMED)"]
    EmailOrder --> PostCreate["Best-effort notifyAdminOfNewOrder and clearUserCartServer"]

    PostCreate --> WaitCheck{"input.waitForFulfillment"}
    WaitCheck -->|"true"| RunInline["Await runOrderFulfillmentLoop inline"]
    WaitCheck -->|"false"| SpawnFulfill["Try start(executeOrderFulfillmentWorkflow); ignore start errors"]
    RunInline --> Ret200["Return 200 OK with order, documents, email, and fulfillment data"]
    SpawnFulfill --> Ret200

    TryCommit -->|"Exception thrown"| CatchRelease["catch: Step releaseReservedStockStep"]
    CatchRelease --> Rethrow(["Rethrow error"])
```

---

## 3. Order Fulfillment Workflow (`executeOrderFulfillmentWorkflow` / `runOrderFulfillmentLoop`)

Defined in [`src/workflows/checkout-workflow.ts`](../src/workflows/checkout-workflow.ts). Runs as a durable event loop listening on `orderFulfillmentHook` (`order-fulfillment:${orderId}`), optionally bounded by `fulfillmentTimeout`.

```mermaid
flowchart TD
    Start(["Start runOrderFulfillmentLoop"]) --> CreateHook["Create orderFulfillmentHook ('order-fulfillment:orderId')"]
    CreateHook --> HasDeadline{"fulfillmentTimeout defined"}
    HasDeadline -->|"Yes (pay_on_collection or pay_on_delivery)"| SetupTimer["Create deadlinePromise = sleep(fulfillmentTimeout)"]
    HasDeadline -->|"No (prepaid)"| NoTimer["No deadlinePromise"]

    SetupTimer --> WaitEvent["Wait for iterator.next() raced with deadlinePromise"]
    NoTimer --> WaitEventNoTimer["Await iterator.next()"]

    WaitEvent --> Outcome{"outcome.timedOut or iterator done"}
    WaitEventNoTimer --> Outcome

    Outcome -->|"Yes"| RelTimeout["Step: releaseReservedStockStep"]
    RelTimeout --> ApplyTimeout["Step: applyOrderStatusStep (CANCELLED, releaseStock: false)"]
    ApplyTimeout --> EndTimeout(["Return finalStatus: CANCELLED, stockReleased: true, timedOut: true"])

    Outcome -->|"No"| Effective["effectiveStatus = event.deliveryFailed ? CANCELLED : event.nextStatus"]
    Effective --> IsCancel{"effectiveStatus == CANCELLED"}
    IsCancel -->|"Yes"| RelCancel["Step: releaseReservedStockStep"]
    RelCancel --> ApplyCancel["Step: applyOrderStatusStep (CANCELLED, deliveryFailed, releaseStock: false)"]
    ApplyCancel --> EndCancel(["Return finalStatus: CANCELLED, stockReleased: true, timedOut: false"])

    IsCancel -->|"No"| ShouldCommit{"COMPLETED, or (pay_then_collect and READY_FOR_COLLECTION)"}
    ShouldCommit -->|"Yes"| CommitStock["Step: commitOrderStockStep"]
    CommitStock --> ApplyCommit["Step: applyOrderStatusStep (effectiveStatus, commitStock: false)"]
    ApplyCommit --> EndCommit(["Return finalStatus: effectiveStatus, stockCommitted: true, timedOut: false"])

    ShouldCommit -->|"No (e.g. PROCESSING, OUT_FOR_DELIVERY)"| ApplyMid["Step: applyOrderStatusStep (effectiveStatus)"]
    ApplyMid --> HasDeadline
```

---

## 4. Standalone Order Status Update (`executeOrderStatusUpdateWorkflow` & `applyOrderStatusStep`)

Used by [`PATCH /api/storefront/orders`](<../src/app/(frontend)/api/storefront/orders/route.ts>) when resuming `orderFulfillmentHook` throws (for example, if the fulfillment workflow is not running). Defined in [`src/workflows/order-status-workflow.ts`](../src/workflows/order-status-workflow.ts) and [`src/workflows/steps/apply-order-status.ts`](../src/workflows/steps/apply-order-status.ts).

```mermaid
flowchart TD
    PatchReq(["PATCH /api/storefront/orders"]) --> GuardAuth["Authenticate Neon Auth user or Payload Admin"]
    GuardAuth --> DocCheck{"action == 'generate_document'"}
    DocCheck -->|"Yes"| GenDoc["Verify ownership/PAID for RECEIPT and generate on-demand document"]

    DocCheck -->|"No"| ValidateStatus["Validate nextStatus/deliveryFailed and role permissions"]
    ValidateStatus --> GuardTerminal{"Order already COMPLETED or CANCELLED"}
    GuardTerminal -->|"Yes"| Ret409Term["Return 409 Conflict"]
    GuardTerminal -->|"No"| GuardCustCancel{"Customer cancelling after READY_FOR_COLLECTION"}
    GuardCustCancel -->|"Yes"| Ret409Cust["Return 409 Conflict"]
    GuardCustCancel -->|"No"| TryHook["Try orderFulfillmentHook.resume"]
    TryHook -->|"Success"| RetHookOK["Wait 25ms, refetch order, return resumed: 'fulfillment'"]
    TryHook -->|"Error"| StartFallback["start(executeOrderStatusUpdateWorkflow)"]

    StartFallback --> FetchOrder["Step applyOrderStatusStep: getOrderByOrderIdServer"]
    FetchOrder --> Found{"Order found"}
    Found -->|"No"| ThrowNotFound(["Throw Order not found"])

    Found -->|"Yes"| ResolveStatus["effectiveStatus = deliveryFailed ? CANCELLED : nextStatus"]
    ResolveStatus --> MarkPaid{"effectiveStatus == COMPLETED and paymentStatus == PENDING"}
    MarkPaid -->|"Yes"| SetPaid["Set paymentStatus = PAID and paidAt = now"]
    MarkPaid -->|"No"| CheckCommit
    SetPaid --> CheckCommit{"commitStock != false and (COMPLETED or pay_then_collect + READY_FOR_COLLECTION)"}

    CheckCommit -->|"Yes"| CommitVar["commitVariantStock('res_' + orderId)"]
    CheckCommit -->|"No"| CheckCancel
    CommitVar --> CheckCancel{"effectiveStatus == CANCELLED"}

    CheckCancel -->|"Yes"| MaybeRelease{"releaseStock != false"}
    MaybeRelease -->|"Yes"| ReleaseVar["releaseVariantStock('res_' + orderId)"]
    MaybeRelease -->|"No"| CheckRefund
    ReleaseVar --> CheckRefund{"paymentStatus == PAID"}
    CheckRefund -->|"Yes"| SetRefunded["Set paymentStatus = REFUNDED"]
    CheckRefund -->|"No"| SendEmail
    SetRefunded --> SendEmail
    CheckCancel -->|"No"| SendEmail["Generate status HTML via ComposeIt and send via Resend"]

    SendEmail --> Persist["Append statusTimeline entry and call updateOrderServer"]
    Persist --> EndOK(["Return order, emailDispatched: true, emailStatus"])
```

---

## 5. Paynow Async Payment Race

For `pay_and_delivery` and `pay_then_collect` orders using Paynow (`paynow_mobile` or `paynow`), the workflow races three signals so payment confirmation resolves as soon as the first terminal update arrives or the timeout expires.

```mermaid
sequenceDiagram
    actor Customer
    participant CheckoutAPI as CheckoutAPI (/api/checkout)
    participant Workflow as Workflow (executeDurableCheckoutWorkflow)
    participant Paynow
    participant WebhookAPI as WebhookAPI (/api/gateways/paynow/update)
    participant StatusAPI as StatusAPI (/api/gateways/paynow/status)

    Customer->>CheckoutAPI: POST /api/checkout (Paynow)
    CheckoutAPI->>Paynow: initiatePaynowPayment()
    Paynow-->>CheckoutAPI: pollUrl and payment instructions
    CheckoutAPI->>Workflow: start(executeDurableCheckoutWorkflow)
    CheckoutAPI-->>Customer: 202 Accepted (orderId, pollUrl, instructions)

    Workflow->>Workflow: reserveInventoryStep()
    Workflow->>Workflow: Create orderPaymentHook ('order-payment:orderId')

    par Webhook callback path
        Paynow->>WebhookAPI: POST status update (SHA-512 signed)
        WebhookAPI->>Workflow: orderPaymentHook.resume() on paid/failed
    and Client status polling path
        Customer->>StatusAPI: POST /api/gateways/paynow/status
        StatusAPI->>Paynow: pollPaynowTransaction(pollUrl)
        Paynow-->>StatusAPI: status (paid / failed / pending)
        StatusAPI->>Workflow: orderPaymentHook.resume() on paid/failed
    and Workflow internal poll path
        loop Every 5000ms while not aborted
            Workflow->>Paynow: pollPaynowUntilTerminalStep(pollUrl)
            Paynow-->>Workflow: status
        end
    and Timeout path
        Workflow->>Workflow: sleep(paymentWaitTimeout default 5m)
    end

    Note over Workflow: First terminal result wins Promise.race, and AbortController cancels polling
    alt Payment authorized (PAID)
        Workflow->>Workflow: processPaymentTransactionStep (PAID)
        Workflow->>Workflow: createOrderAndDocumentsStep (ZIMRA, PDFs, email, order)
        Workflow->>Workflow: Start or await fulfillment loop
    else Payment failed or timed out
        Workflow->>Workflow: releaseReservedStockStep()
        Workflow-->>Workflow: Return 402 (failed) or 408 (timeout)
    end
```

---

## 6. Stock Reservation State Machine & Payment Options

### Stock Reservation Ledger (`stock-reservations`)

Transitions managed in [`src/lib/payload-server.ts`](../src/lib/payload-server.ts) using a keyed FIFO async mutex (`withInventoryLock`) and a `beforeChange` Postgres advisory lock (`pg_advisory_xact_lock`).

```mermaid
stateDiagram-v2
    [*] --> RESERVED: reserveVariantStock (reservedStock += qty)
    RESERVED --> COMMITTED: commitVariantStock (reservedStock -= qty, stock -= qty)
    RESERVED --> RELEASED: releaseVariantStock (reservedStock -= qty on fail, timeout, or cancel)
    RESERVED --> EXPIRED: expireStaleReservationsUnlocked (reservedStock -= qty after expiresAt)
    COMMITTED --> RELEASED: releaseVariantStock (stock += qty on post-commit cancel)
    RELEASED --> [*]
    EXPIRED --> [*]
```

### Payment Options Matrix

Derived from [`PAYMENT_OPTIONS`](../src/lib/utils/products.ts) and [`src/workflows/checkout-workflow.ts`](../src/workflows/checkout-workflow.ts):

| Payment Option      | Fulfillment Method | Requires Payment Upfront      | Initial Reservation TTL                     | Fulfillment Timeout | Stock Commit Trigger                  |
| ------------------- | ------------------ | ----------------------------- | ------------------------------------------- | ------------------- | ------------------------------------- |
| `pay_and_delivery`  | `DELIVERY`         | Yes (`requiresCardNow: true`) | `paymentWaitTimeout` (`5m`, fallback `30m`) | None (`undefined`)  | `COMPLETED`                           |
| `pay_then_collect`  | `COLLECTION`       | Yes (`requiresCardNow: true`) | `paymentWaitTimeout` (`5m`, fallback `30m`) | None (`undefined`)  | `READY_FOR_COLLECTION` or `COMPLETED` |
| `pay_on_delivery`   | `DELIVERY`         | No (`PENDING`)                | `payOnDeliveryTimeout` (`24h`)              | `24h`               | `COMPLETED` (also marks `PAID`)       |
| `pay_on_collection` | `COLLECTION`       | No (`PENDING`)                | `payOnCollectionTimeout` (`8h`)             | `8h`                | `COMPLETED` (also marks `PAID`)       |
