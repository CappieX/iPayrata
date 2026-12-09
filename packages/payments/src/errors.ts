/** Base class for all payment-domain errors. */
export class PaymentDomainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** Thrown when an illegal transaction status transition is attempted. */
export class InvalidTransactionTransitionError extends PaymentDomainError {
  constructor(
    public readonly from: string,
    public readonly to: string,
  ) {
    super(`Invalid transaction transition: '${from}' -> '${to}'`);
  }
}

/** Thrown when a financial invariant would be violated. */
export class FinancialInvariantError extends PaymentDomainError {}
