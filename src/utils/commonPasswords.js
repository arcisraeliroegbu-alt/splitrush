// Passwords and password words that are among the first things attackers try (audit M3). Kept short on
// purpose: utils/passwordPolicy also refuses repeats, keyboard and number runs, and these words with
// digits or symbols around them ("Password2024!", "P@ssw0rd1"), which covers most of the long lists.
// Lower case. Edit freely; nothing else depends on the order.

// Whole passwords (10+ characters) that the rules in passwordPolicy wouldn't otherwise catch.
const PASSWORDS = [
  '1234567891', '12345678910', '1234554321', '1122334455', '1234512345', '1qaz2wsx3edc', '1qazxsw23edc',
  'qweasdzxc123', '123qweasdzxc', 'qazwsxedc123', 'zaq12wsx', 'zaq1zaq1zaq1', '1q2w3e4r5t6y', 'q1w2e3r4t5y6',
  'a1b2c3d4e5f6', 'abc1234567', 'abcd123456', 'abcde12345', 'qwer1234asdf', 'asdf1234qwer', 'qwerty12345',
  '123456789a', '123456789q', 'a123456789', 'q123456789', 'pass123456', 'iloveyou12', '147258369a',
  'ilovegod123', 'godislove1', 'jesusislord', 'jesusisking', 'thankyoujesus', 'mypassword1', 'mynewpassword',
  'manchesterunited', 'manutd1234', 'chelseafc1', 'arsenalfc1', 'liverpoolfc', 'superstar1', 'samsung123',
  'iphone1234', 'nokia12345', 'computer123', 'blackberry', 'football10', 'basketball', 'skateboard',
  'spiderman1', 'butterfly1', 'chocolate1', 'sweetheart', 'strawberry', 'friendship', 'motherland',
];

// Words that make a weak password on their own or with digits/symbols around them.
const WORDS = [
  'password', 'pass', 'passwd', 'qwerty', 'qwertyuiop', 'asdfgh', 'asdfghjkl', 'zxcvbn', 'zxcvbnm', 'qazwsx',
  'abcdef', 'abcdefg', 'abcdefgh', 'iloveyou', 'iloveu', 'loveyou', 'love', 'lover', 'welcome', 'letmein',
  'admin', 'administrator', 'login', 'master', 'monkey', 'dragon', 'shadow', 'secret', 'changeme', 'default',
  'trustno', 'guest', 'user', 'test', 'testing', 'hello', 'freedom', 'whatever', 'computer', 'internet',
  'football', 'baseball', 'soccer', 'princess', 'sunshine', 'superman', 'batman', 'starwars', 'michael',
  'jennifer', 'babygirl', 'jesus', 'jesuschrist', 'godisgood', 'blessed', 'blessing', 'favour', 'goodluck',
  'nigeria', 'naija', 'lagos', 'abuja', 'chelsea', 'arsenal', 'liverpool', 'manutd', 'manchester',
  'barcelona', 'realmadrid', 'money', 'success', 'winner', 'mypassword', 'newpassword', 'yourpassword',
  'splitrush', 'netflix', 'spotify', 'google', 'gmail', 'yahoo', 'facebook', 'instagram',
];

module.exports = { PASSWORDS: new Set(PASSWORDS), WORDS: new Set(WORDS) };
