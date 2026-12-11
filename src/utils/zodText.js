// zod 4 dropped `required_error` / `invalid_type_error`: a text field whose message differs when it is
// missing and when it is the wrong type. Usage: text('Enter your first name', 'Enter a valid first name').
const { z } = require('zod');

const text = (requiredMessage, invalidMessage = requiredMessage) => z.string({
  error: (issue) => (issue.input === undefined ? requiredMessage : invalidMessage),
});

module.exports = { text };
