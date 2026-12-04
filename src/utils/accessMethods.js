// The three access delivery methods, used everywhere by these exact identifiers:
//   'invitation'  - Invited: the sharer invites the member's email in the service, then marks it sent.
//   'credentials' - Password: an encrypted shared login, revealed in-app only to paid members.
//   'invite_link' - Invitation link: an encrypted join link, revealed in-app only to paid members.
// A method is usable only when the service's terms review approved it AND the plan lists it.
const { AppError } = require('./errors');

const METHODS = ['invitation', 'credentials', 'invite_link'];
// Methods whose access details are stored encrypted (subscription_credentials) and delivered instantly.
const SECRET_METHODS = ['credentials', 'invite_link'];
const SERVICE_FLAG = {
  invitation: 'invitation_sharing_allowed',
  credentials: 'credential_sharing_allowed',
  invite_link: 'invite_link_sharing_allowed',
};
const LABEL = { invitation: 'Invited', credentials: 'Password (shared login)', invite_link: 'Invitation link' };

const isSecretMethod = (method) => SECRET_METHODS.includes(method);
const serviceAllows = (service, method) => METHODS.includes(method) && Boolean(service && service[SERVICE_FLAG[method]]);
const planAllows = (plan, method) => !plan || !plan.sharing_methods || plan.sharing_methods.includes(method);

function assertMethodAllowed(service, plan, method) {
  if (!METHODS.includes(method)) throw new AppError(422, 'Choose a valid access method', 'INVALID_ACCESS_METHOD');
  if (!serviceAllows(service, method)) throw new AppError(422, 'This access method is not approved for the service', 'ACCESS_METHOD_NOT_ALLOWED');
  if (!planAllows(plan, method)) throw new AppError(422, 'The selected plan does not allow this access method', 'ACCESS_METHOD_NOT_ALLOWED');
}

module.exports = { METHODS, SECRET_METHODS, SERVICE_FLAG, LABEL, isSecretMethod, serviceAllows, planAllows, assertMethodAllowed };
