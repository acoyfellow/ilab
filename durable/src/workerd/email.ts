export class EmailMessage {
  constructor() {
    throw new Error('cloudflare:email is not available in standalone workerd');
  }
}
