// Help Centre and FAQ content (one source for /help/<category> and /faqs). Every rule number comes
// from `f` (infoPageController.facts(): the same constants and settings the money code uses), and
// provider-specific answers follow `site.fundingProvider`. Answers are trusted HTML written here (no
// user input). An answer used in two categories is defined once (SHARED) and appears once on /faqs.
// Keep answers true to the code: nothing here may describe a feature that doesn't exist.

const link = (href, text) => `<a href="${href}">${text}</a>`;
const contact = (category, text = 'contact us') => link(`/contact?category=${category}`, text);
const paystack = (site) => site.fundingProvider === 'paystack';

const SHARED = {
  'join-offer': {
    q: 'How do I join a subscription?',
    a: (f) => `<p>Open an offer, check its details and choose to join. Checkout shows the seat price, the ${f.serviceFee} service fee and the total before you pay. For offers delivered by email invitation, you also enter the email address the invite should go to.</p>
      <p>You pay from your SplitRush wallet or by bank transfer, and your seat is held while you pay. Some offers ask the Sharer to approve you first: the Sharer has ${f.approvalHours} hours to approve, and you then have ${f.payAfterApprovalMinutes} minutes to pay. After payment, your subscription appears in ${link('/home/subs', 'My subs')}.</p>`,
  },
  'dispute-window': {
    q: 'How long do I have to raise a dispute?',
    a: (f) => `<p>You can open a case at any time during your active subscription and up to <strong>${f.disputeAfterHours} hours after it ends</strong>. The deadline is based on the end time recorded on your subscription in My subs. After that, the ${f.periodDays}-day period is treated as complete.</p>`,
  },
  'create-account': {
    q: 'How do I create a SplitRush account?',
    a: (f, site) => `<p>Choose Create account, then either sign up with your name, email address, phone number and a password (${f.passwordMin} to ${f.passwordMax} characters, not your email or username), or choose Continue with Google. You accept the ${link('/terms', 'Terms')} and ${link('/privacy', 'Privacy Policy')} when you sign up.</p>
      <p>If you sign up with an email and password, we email you a 6-digit code; enter it to verify your email before you continue (it expires in 10 minutes, and you can ask for a new one). Google sign-ups don't need a code, because Google has already confirmed the address.${paystack(site) ? ' If you sign up with Google, we may ask for your phone number afterwards so we can open your wallet account.' : ''}</p>`,
  },
};

const CATEGORIES = [
  {
    slug: 'getting-started',
    title: 'Getting started',
    sub: 'New to SplitRush? Start here.',
    icon: 'start',
    description: 'What SplitRush is, how Joiners and Sharers use it, and how to create an account, join an offer or start sharing.',
    items: [
      { id: 'what-is-splitrush', q: 'What is SplitRush?', a: () => `<p>SplitRush is a subscription-sharing marketplace for people in Nigeria. It connects people who have spare seats on eligible subscriptions (Sharers) with people who want to share the cost (Joiners).</p>` },
      { id: 'how-it-works-faq', q: 'How does SplitRush work?', a: (f) => `<p>A Sharer lists spare seats on a subscription they own. A Joiner picks an offer, pays for a seat and gets access the way the offer describes. Each seat lasts ${f.periodDays} days from when access is delivered.</p>
        <p>SplitRush holds the Sharer's earnings until the subscription period has ended without problems, and helps when something goes wrong. See ${link('/how-it-works', 'How it works')}.</p>` },
      { id: 'joiner-vs-sharer', q: 'What is the difference between a Joiner and a Sharer?', a: () => `<p>A <strong>Joiner</strong> pays for a seat on someone else's subscription and uses it for that period. A <strong>Sharer</strong> owns a subscription with spare seats, lists them on SplitRush, gives members access and earns from each seat.</p>` },
      { id: 'both-roles', q: 'Can I use SplitRush as both a Joiner and a Sharer?', a: () => `<p>Yes. One account can join offers and list seats, as long as you follow the platform rules. Your wallet keeps money you can spend (Spending balance) separate from money you have earned (Earnings balance).</p>` },
      { ref: 'create-account' },
      { id: 'explore-offers', q: 'How do I explore available subscriptions?', a: () => `<p>Signed in, open ${link('/home/explore', 'Explore subs')} to see every published offer and filter by category. Offers also appear on our ${link('/#offers', 'home page')}. Each offer shows the price for the subscription period, how many seats are left and how access is delivered. Offers sold by SplitRush itself carry the SplitRush badge, and offers from verified Sharers carry the Verified badge.</p>` },
      { ref: 'join-offer' },
      { id: 'become-sharer', q: 'How do I become a Sharer?', a: (f) => `<p>Any SplitRush account can share. Choose ${link('/home/share', 'Share a subscription')}, pick a service SplitRush has approved for sharing and the plan you own, and publish your offer. Every offer is reviewed before it goes live. New Sharers can have up to ${f.newSharerListingCap} open offers at a time.</p>
        <p>Only share subscriptions your plan allows you to share. You are responsible for following your provider's terms.</p>` },
      { id: 'create-listing', q: 'How do I create a subscription listing?', a: (f) => `<p>In ${link('/home/share', 'Share a subscription')} you go through a few short steps:</p>
        <ul><li>Choose the service and your plan.</li>
        <li>Choose your profit, between ${f.profitMin} and ${f.profitMax} of the plan's price. You see the seat price and what you earn per seat.</li>
        <li>Choose how members get access (email invitation, login details or an invite link) and whether join requests are accepted automatically. Login details and invite links are stored encrypted and shown only to members who have paid.</li>
        <li>Review and publish. SplitRush reviews the offer before it goes live.</li></ul>
        <p>Manage your offers and members in ${link('/home/listings', 'My shared plans')}.</p>` },
      { id: 'allowed-services', q: 'Which subscriptions can I list?', a: () => `<p>Only services SplitRush has reviewed and approved for sharing, and only if your plan lets you share the seat the way you offer it. You are responsible for following your provider's terms. SplitRush may remove offers that break provider rules or these policies.</p>` },
      { id: 'pricing', q: 'Can I set my own price?', a: (f) => `<p>You choose your profit, between ${f.profitMin} and ${f.profitMax} of the plan's price. The seat price is the plan's price plus your profit, split across the member seats, and you see it before you publish.</p>` },
      { id: 'fees', q: 'Does SplitRush charge a fee?', a: (f) => `<p>Yes. Joiners pay a ${f.serviceFee} service fee on top of the seat price; you see the seat price, the fee and the total before you pay. Sharers: SplitRush keeps ${f.profitFee} of your profit, and you see your earnings per seat when you set up an offer.</p>` },
      { id: 'provider', q: 'Is SplitRush a subscription provider?', a: () => `<p>No. SplitRush is a marketplace. The subscriptions themselves are provided by their own companies, and SplitRush is not affiliated with or endorsed by them. Some seats are offered by SplitRush itself through its Official Store, marked with the SplitRush badge.</p>` },
    ],
  },
  {
    slug: 'subscriptions',
    title: 'Subscriptions',
    sub: 'Access, problems and the end of your subscription.',
    icon: 'subs',
    description: 'Getting access to a subscription you joined, what to do when it stops working, and what happens when your subscription period ends.',
    items: [
      { ref: 'join-offer' },
      { id: 'access-instructions', q: 'How do I receive subscription access?', a: (f) => `<p>Access is delivered the way the offer says, once your payment is confirmed:</p>
        <ul><li><strong>Email invitation:</strong> the Sharer sends an invite to the email you gave at checkout within ${f.deliveryHours} hours. If it isn't sent in time, you can cancel from your subscription page for a full refund to your wallet.</li>
        <li><strong>Login details</strong> or an <strong>invite link:</strong> available straight away on your subscription in My subs.</li></ul>
        <p>Your ${f.periodDays} days start when access is delivered.</p>` },
      { id: 'find-subs', q: 'Where can I find my active subscriptions?', a: () => `<p>In ${link('/home/subs', 'My subs')}. Each subscription you joined shows its status and how much time is left, and opens to its own page with your access, your end date and any problem reports.</p>` },
      { id: 'open-access', q: 'How do I access my subscription after joining?', a: (f) => `<p>Open the subscription in ${link('/home/subs', 'My subs')}. For login details or an invite link, tap to reveal them; they show for a short time and are never sent by email. For an email invitation, accept the invite from the subscription provider in your inbox.</p>
        <p>Then tell us whether your access works. If you don't answer within ${f.autoConfirmHours} hours, it is treated as working, but you can still report a problem later.</p>` },
      { id: 'access-methods', q: 'What access delivery methods does SplitRush support?', a: () => `<p>Three, depending on the offer: an <strong>email invitation</strong> from the Sharer to your email address, shared <strong>login details</strong>, or an <strong>invite link</strong>. The offer shows its method before you pay. Login details and invite links are stored encrypted and shown only to members who have paid.</p>` },
      { id: 'access-problem', q: 'What should I do if I cannot access a subscription?', a: (f) => `<p>Check your access instructions first and make sure you used the right account or email. If it still doesn't work, report the problem from your subscription page in ${link('/home/subs', 'My subs')}, with the time it started. Report it quickly: automatic refunds count from up to ${f.refundLookbackHours} hours before your report. The Sharer then has ${f.fixHours} hours to fix it.</p>` },
      { id: 'access-stops', q: 'What happens if my subscription access stops working?', a: (f) => `<p>Report it from your subscription page with the time it started. The Sharer has ${f.fixHours} hours to fix it and can reply to you there. If it isn't fixed in time, you choose to:</p>
        <ul><li>keep waiting,</li><li>leave the seat and get the unused time refunded to your wallet, or</li><li>open a case with SplitRush.</li></ul>
        <p>If ${f.groupReportThreshold} or more members report a problem within ${f.groupReportHours} hours, the offer is paused while SplitRush looks into it.</p>` },
      { id: 'expiry-dates', q: 'How do subscription expiry dates work?', a: (f) => `<p>Each seat lasts ${f.periodDays} days, starting when access is delivered. My subs shows your end date and a countdown. If you renew, the new ${f.periodDays} days start straight after the current ones end.</p>` },
      { id: 'cancelling', q: 'Can I cancel an active subscription?', a: (f) => `<p>You don't need to. Subscriptions on SplitRush never renew automatically: your access runs until the end date and then stops, unless you choose to renew.</p>
        <p>Stopping early doesn't give a refund for the time left. The exception is an access problem the Sharer doesn't fix within ${f.fixHours} hours: you can then leave the seat and get the unused time refunded. See the ${link('/refund-policy', 'Refund &amp; Cancellation Policy')}.</p>` },
      { id: 'sharer-failure', q: 'What happens if a Sharer cannot provide access for the full subscription period?', a: (f) => `<p>Sharers are expected to keep access working for the whole period. If an invitation isn't sent within ${f.deliveryHours} hours, you get a full refund. If access stops and isn't fixed within ${f.fixHours} hours, you can leave and get the unused time refunded, or open a case. Missed deliveries and unfixed problems are recorded against the Sharer.</p>` },
      { id: 'report-problem', q: 'How do I report a subscription problem?', a: () => `<p>Open the subscription in ${link('/home/subs', 'My subs')} and choose Report a problem. Our ${link('/home/report-problem', 'Report a Problem')} page lists your subscriptions that can still be reported and explains the steps. For payment, wallet or account problems, ${contact('general', 'contact us')}.</p>` },
      { ref: 'dispute-window' },
      { id: 'expiry', q: 'What happens when my subscription expires?', a: (f) => `<p>Your access ends at the end date shown in My subs and we let you know. You then have ${f.disputeAfterHours} hours to report any access problem from that ${f.periodDays}-day period. You can renew at the same price from My subs; renewal isn't available while a problem or case is still open.</p>` },
    ],
  },
  {
    slug: 'payments-wallet',
    title: 'Payments & wallet',
    sub: 'Funding, balances, earnings and withdrawals.',
    icon: 'wallet',
    description: 'How your SplitRush wallet works, how to fund it and pay for seats, when Sharer earnings are released and how withdrawals work.',
    items: [
      { id: 'wallet', q: 'What is my SplitRush wallet?', a: () => `<p>Your wallet records your money on SplitRush. It has two balances: your <strong>Spending balance</strong> (money you add and refunds, used to pay for seats) and your <strong>Earnings balance</strong> (released Sharer earnings). See every movement in ${link('/home/transactions', 'Transactions')}.</p>` },
      { id: 'two-balances', q: 'Why does my wallet have two balances?', a: () => `<p>To keep money you put in separate from money you earned. Your Spending balance pays for seats. Your Earnings balance holds Sharer earnings once they are released. Both can be withdrawn to a bank account in your name; each withdrawal comes from one balance.</p>` },
      { id: 'fund-wallet', q: 'How do I fund my SplitRush wallet?', a: (f, site) => (paystack(site)
        ? `<p>Choose Add money. Your wallet has its own bank account number, opened for you by our payment partner Paystack. Transfer to it from any Nigerian bank app, at any time; your wallet is updated once the transfer is confirmed. Your Spending balance can hold up to ${f.walletCap}.</p>`
        : `<p>Choose Add money, enter an amount between ${f.flwMinDeposit} and ${f.flwMaxDeposit}, and you get a one-time bank account number to transfer to. Your wallet is credited once our payment partner confirms the transfer. Your Spending balance can hold up to ${f.walletCap}.</p>`) },
      { id: 'dva-funding', q: 'How does Paystack Dedicated Virtual Account funding work?', a: (f, site) => (paystack(site)
        ? `<p>It's a bank account number that belongs to your wallet. The first time you choose Add money, we ask for your phone number and your agreement to the Terms (if we don't have them yet), and Paystack opens the account in your name. After that, Add money always shows the same account number.</p>
          <p>Send money to it from any bank app, whenever you like. Once Paystack confirms the transfer, it's added to your Spending balance. A transfer that would take your Spending balance above ${f.walletCap} is held until our team reviews it.</p>`
        : `<p>Wallet top-ups currently use a one-time account number for each top-up instead: choose Add money, enter the amount and transfer to the account number shown.</p>`) },
      { id: 'funding-details', q: 'Why do you need my name and phone number to fund my wallet?', a: (f, site) => (paystack(site)
        ? `<p>Our payment partner needs your name, email address and phone number to open a bank account number in your name. We only ask for it after you have accepted our Terms, which explain this. See the ${link('/privacy#payment-information', 'Privacy Policy')}.</p>`
        : `<p>Our payment partner needs your name, email address and phone number to create the account number you transfer to. See the ${link('/privacy#payment-information', 'Privacy Policy')}.</p>`) },
      { id: 'bank-transfer-funding', q: 'Can I fund my wallet using a bank transfer?', a: () => `<p>Yes. Bank transfer is how you fund your wallet: send money from any Nigerian bank app to the account number shown under Add money.</p>` },
      { id: 'pay-with-wallet', q: 'Can I join a subscription using my wallet balance?', a: () => `<p>Yes. At checkout, choose to pay from your wallet; the total is taken from your Spending balance. If you don't have enough, checkout shows how much more you need and lets you add money first.</p>` },
      { id: 'pay', q: 'Can I pay using bank transfer during subscription checkout?', a: () => `<p>Yes. Choose bank transfer and you get a one-time account number, created by our payment partner Flutterwave, for that payment only. Transfer the exact amount shown before the time runs out. Your seat is held while you pay, and you get access once the payment is confirmed.</p>` },
      { id: 'funding-not-showing', q: 'Why has my wallet not been credited?', a: (f, site) => `<p>Usually the transfer hasn't been confirmed yet: bank transfers are normally confirmed within minutes but can take longer when banks are slow.${paystack(site) ? " In the Add money window you can choose I've sent the money to check again." : ''} A transfer is also held for review if it would take your Spending balance above ${f.walletCap}${paystack(site) ? '' : ' or doesn\'t match the amount you chose'}.</p>
        <p>Check ${link('/home/transactions', 'Transactions')} first. If the money left your bank but nothing shows after a reasonable time, ${contact('wallet_funding')} with your bank's transaction reference or session ID. Don't send the money again while the first transfer is being checked.</p>` },
      { id: 'paid-not-updated', q: 'What should I do if my payment is successful but my balance does not update?', a: () => `<p>Don't pay again. Payments are only applied after our payment partner confirms them, which can take a little while. If a payment for a seat arrives late and the seat is still free, you get the seat; if it isn't, the money is added to your wallet. A payment that doesn't match what we expected is held for our team, and we tell you when it is resolved.</p>
        <p>If nothing has changed after a reasonable time, ${contact('payment')} with your bank's transaction reference. Never share your password, PIN or OTP.</p>` },
      { id: 'unspent-balance', q: "Can I get back money in my wallet that I haven't spent?", a: (f) => `<p>Yes. You can withdraw your Spending balance to a bank account in your name. The minimum withdrawal is ${f.minWithdrawal}, there's no fee, and withdrawals are paid ${f.payoutTimeText}. Withdrawals are paused while you owe SplitRush money. See How do I withdraw available earnings? below for the bank account steps.</p>` },
      { id: 'pending-earnings', q: 'What are pending Sharer earnings?', a: (f) => `<p>When a member pays for a seat on your offer, your share of the payment first appears as pending earnings. It stays pending during the member's ${f.periodDays}-day period and can't be withdrawn yet. See them in ${link('/home/earnings', 'Earnings')}.</p>` },
      { id: 'pending-vs-available', q: 'What is the difference between pending and available earnings?', a: () => `<p>Pending earnings come from members whose period hasn't ended or whose release conditions aren't met yet. Released (available) earnings have met them, sit in your Earnings balance and can be withdrawn.</p>` },
      { id: 'earnings-release', q: 'When do pending Sharer earnings become available?', a: (f) => `<p>${f.releaseAfterHours} hours after the member's ${f.periodDays}-day period ends${f.newSharerHoldDays > 0 ? ` (${f.newSharerHoldDays} days later for new Sharers)` : ''}, as long as access was delivered and there is no open case, pending refund, unresolved access problem or hold on that payment. They are then added to your Earnings balance.</p>` },
      { id: 'why-pending', q: 'Why are my earnings pending?', a: (f) => `<p>Usually because the member's ${f.periodDays}-day period hasn't ended yet. Earnings also stay pending while access hasn't been delivered, while a problem report is unresolved, while a case or refund for that seat is open, or while SplitRush has placed a hold on them. They are released once these are cleared.</p>` },
      { id: 'withdraw-pending', q: 'Can I withdraw pending earnings?', a: () => `<p>No. Only money in your Earnings balance (released earnings) or your Spending balance can be withdrawn.</p>` },
      { id: 'withdrawals', q: 'How do I withdraw available earnings?', a: (f) => `<p>First add your bank account: choose Add a method in ${link('/home/earnings', 'Earnings')} (or Change bank account in ${link('/home/settings/payout', 'Settings → Payout account')}). You give your legal name (your full name as it appears on your bank account) once, confirm it's you with a code we email you, then choose your bank and enter your account number. We get the account name from your bank; it must be in the same name as your SplitRush account (the order of the names doesn't matter). If the names don't match, or the account needs a closer look, our team checks it first. Every new bank account can be used ${f.newAccountWaitHours} hours after you add it; if you're replacing an account, your current one keeps working until then.</p>
        <p>Then choose Withdraw, pick the balance and the amount (minimum ${f.minWithdrawal}, at most ${f.maxWithdrawal} at a time and ${f.dailyWithdrawalLimit} a day), check the details and enter your ${f.pinLength}-digit withdrawal PIN (you create it before your first withdrawal). There's no fee: you receive the full amount. The money is set aside straight away (it shows as Frozen), and our team pays it to your bank account ${f.payoutTimeText}; we email you when it's paid. You can have one withdrawal waiting at a time. Withdrawals are paused while you owe SplitRush money, and for ${f.securityCooldownHours} hours after you change your password, email address or legal name, or reset your PIN.</p>` },
      { id: 'withdrawal-pin', q: 'What is the withdrawal PIN?', a: (f) => `<p>A ${f.pinLength}-digit PIN you enter every time you withdraw. It's separate from your password. You can set, change or reset it in ${link('/home/settings/security', 'Settings → Security')}. After ${f.pinMaxAttempts} wrong tries in a row it locks, and you reset it by confirming it's you (your password and a code we email you, or just the code if you sign in with Google). Withdrawals pause for ${f.securityCooldownHours} hours after a reset. Never share your PIN with anyone, including people who say they work for SplitRush.</p>` },
      { id: 'withdrawal-status', q: 'Why is my withdrawal still pending?', a: (f) => `<p>Our team pays withdrawals to your bank by hand, ${f.payoutTimeText}. Until then it shows as Requested in ${link('/home/withdrawals', 'My withdrawals')}, and the money is set aside (Frozen) so it can't be spent twice. Once it's paid you see Completed and the bank's reference, and we email you. ${contact('withdrawal', 'Contact us')} with the withdrawal reference if it takes longer.</p>` },
      { id: 'withdrawal-failed', q: 'What happens if a withdrawal fails?', a: () => `<p>If we can't pay a withdrawal, it's Rejected and we tell you why; the full amount goes straight back to the balance it came from. If a payment we sent is returned by your bank, we mark it Failed once the money is back with us and return the full amount to your balance. Either way you are never paid twice or charged twice.</p>` },
    ],
  },
  {
    slug: 'refunds-disputes',
    title: 'Refunds & disputes',
    sub: 'When something goes wrong.',
    icon: 'cases',
    description: 'When you can get a refund, how cases (disputes) work, how partial refunds are worked out and where refunds go.',
    items: [
      { id: 'refund-eligibility', q: 'Are all subscription purchases refundable?', a: () => `<p>No. Refunds depend on what happened: access never delivered, access that stopped and wasn't fixed, or a case decided in your favour. They are decided under the ${link('/refund-policy', 'Refund &amp; Cancellation Policy')}.</p>` },
      { id: 'voluntary-cancel-refund', q: 'Can I get a refund if I voluntarily cancel an active subscription?', a: (f) => `<p>No. If you stop using a subscription that works, the rest of the ${f.periodDays} days isn't refunded. Subscriptions don't renew automatically, so you simply don't renew. See the ${link('/refund-policy', 'Refund &amp; Cancellation Policy')}.</p>` },
      { id: 'report-problem-faq', q: 'What happens if a Sharer fails to provide subscription access?', a: (f) => `<p>Sharers are expected to provide access for the full period.</p>
        <ul><li>If an email invitation isn't sent within ${f.deliveryHours} hours, you can cancel from your subscription page and get a full refund.</li>
        <li>If access stops, report it. If it isn't fixed within ${f.fixHours} hours, you can leave and get the unused time refunded, or open a case.</li></ul>` },
      { id: 'request-refund', q: 'How do I request a refund?', a: (f) => `<p>From your subscription page in ${link('/home/subs', 'My subs')}: cancel an invitation that wasn't sent within ${f.deliveryHours} hours, leave the seat after an unfixed problem, or open a case. For a payment that went wrong (for example a transfer that wasn't applied), ${contact('refund')}.</p>` },
      { id: 'report-failed', q: 'How do I report a failed subscription-sharing transaction?', a: () => `<p>If you paid but didn't get working access, report it from your subscription page in ${link('/home/subs', 'My subs')} (see ${link('/home/report-problem', 'Report a Problem')}). If the payment itself failed or wasn't applied, ${contact('payment')} with your bank's transaction reference.</p>` },
      { ref: 'dispute-window' },
      { id: 'after-dispute', q: 'What happens after I submit a dispute?', a: (f) => `<p>The Sharer has ${f.sharerReplyHours} hours to respond. SplitRush then reviews the case using the order and payment records, the access history and problem reports, and the messages on the case, and may ask either of you for more information. The decision can be a full refund, a partial refund or no refund. Either side can appeal within ${f.appealHours} hours of the decision.</p>` },
      { id: 'partial-refunds', q: 'How are partial refunds determined?', a: (f) => `<p>By how much of the ${f.periodDays}-day period you couldn't use: you're refunded for the hours without working access, counted from up to ${f.refundLookbackHours} hours before you reported the problem. If it started earlier, open a case so SplitRush can look at it. Any later ${f.periodDays}-day period you already paid for is refunded in full if your seat ends early. Short interruptions that were fixed and add up to ${f.deMinimisHours} hours or less aren't refunded. If access is never delivered within ${f.deliveryHours} hours, you get a full refund.</p>` },
      { id: 'refund-destination', q: 'How will an approved refund be credited?', a: () => `<p>Approved refunds are added to your SplitRush wallet (Spending balance). You can use them for another subscription or withdraw them to a bank account in your name.</p>` },
      { id: 'charged-failed', q: 'What should I do if I am charged but my transaction fails?', a: () => `<p>Don't pay again. If your bank transfer arrives after the payment time ran out, you still get the seat if one is free; if not, the money is added to your wallet. If the amount doesn't match, the payment is held, we let you know, and our team either adds the confirmed amount to your wallet or returns it. If you hear nothing, ${contact('payment')} with your bank's transaction reference.</p>` },
      { id: 'paid-twice', q: 'What happens if I accidentally pay twice?', a: () => `<p>You can't buy two seats on the same offer, and a repeated checkout request isn't charged twice. If you transferred money twice, ${contact('payment')} with both bank references. Money SplitRush received but couldn't use for your seat is added to your wallet or, if it needs checking, reviewed by our team first.</p>` },
      { id: 'dispute-earnings', q: 'Can a dispute affect Sharer earnings?', a: () => `<p>Yes. While a case or problem for a seat is open, the Sharer's earnings for that seat stay pending. A refund is taken from those earnings. If the earnings were already released, the amount is recovered from the Sharer's future earnings, and their withdrawals are paused until it's cleared.</p>` },
      { id: 'evidence', q: 'What evidence should I provide when reporting a problem?', a: () => `<p>Describe what happened in plain words: when the problem started, what you see when you try to use the subscription (for example an error message), and what you've already tried. For payment problems, include your bank's transaction reference or session ID. SplitRush may ask for more information on the case page.</p>
        <p>Never send your password, PIN or OTP to anyone, including SplitRush.</p>` },
    ],
  },
  {
    slug: 'account-security',
    title: 'Account & security',
    sub: 'Keep your account safe.',
    icon: 'shield',
    description: 'Signing up, passwords and Google sign-in, changing your email or phone number, keeping your account safe and closing your account.',
    items: [
      { ref: 'create-account' },
      { id: 'change-password', q: 'How do I change my password?', a: (f) => `<p>Go to ${link('/home/settings/security', 'Settings → Security')} and choose Change password. You need your current password; the new one must be ${f.passwordMin} to ${f.passwordMax} characters and not your email or username. Your other devices are signed out.</p>
        <p>Can't sign in? Choose Forgot password on the ${link('/?auth=login', 'sign-in')} screen and follow the link we email you.</p>` },
      { id: 'google-signin', q: 'What if I signed up using Google?', a: () => `<p>You sign in with Continue with Google, and your account has no SplitRush password. When you add a payout account or change your legal name, we email you a 6-digit code to confirm it's you. To change your email address you need a password: in ${link('/home/settings/security', 'Settings → Security')}, choose Email me a link to add a password. Once your email changes, the old Google sign-in stops opening your account; use Continue with Google with the new address to link it again.</p>` },
      { id: 'contact-details', q: 'How do I update my email address?', a: (f) => `<p>Go to ${link('/home/settings/contact', 'Settings → Contact details')} and choose Change email. Enter the new address and your current password. We send a link to the new address (valid for ${f.emailChangeHours} hours) and tell your current address about the request. Your current email keeps working until you open the link.</p>` },
      { id: 'change-phone', q: 'How do I update my phone number?', a: () => `<p>There isn't a self-service option yet. ${contact('account_security', 'Contact us')} and we'll help. Your phone number is never shown to other users.</p>` },
      { id: 'stay-safe', q: 'How do I keep my SplitRush account secure?', a: () => `<ul><li>Use a password you don't use anywhere else.</li>
        <li>Never share your password, PIN or OTP. SplitRush staff will never ask for them.</li>
        <li>Read our security emails: we tell you when your password, email or payout account changes.</li>
        <li>If you used a shared or public device, use Sign out of other devices in ${link('/home/settings/security', 'Settings → Security')}.</li></ul>` },
      { id: 'account-compromised', q: 'What should I do if I suspect someone has accessed my account?', a: () => `<p>Change your password straight away in ${link('/home/settings/security', 'Settings → Security')} (this signs out your other devices), or use Forgot password if you can't sign in. Then check your email address and payout account in Settings, and ${contact('account_security', 'contact us')}. Don't share your password or codes with anyone who contacts you about it.</p>` },
      { id: 'restricted', q: 'Why has my account been restricted?', a: () => `<p>Accounts can be limited or suspended to protect members, for example after repeated missed deliveries or unfixed access problems, or while we check suspicious activity. A Sharer with a limit may have fewer offers or be unable to sell for a time. If your account has been restricted, ${contact('account_security', 'contact us')} and we'll explain what you can do.</p>` },
      { id: 'contact-us', q: 'How do I contact support about an account problem?', a: (f, site) => `<p>Use the ${contact('account_security', 'Contact page')} and choose Account and security${site.supportEmail ? `, or email ${site.supportEmail}` : ''}. Never include your password, PIN or OTP.</p>` },
      { id: 'close-account', q: 'How do I request account closure?', a: () => `<p>${contact('account_security', 'Contact us')}. There isn't a self-service option. Active subscriptions, balances, pending earnings, withdrawals and open cases need to be settled before your account can be closed. Some records are kept after closure for legal and accounting reasons.</p>` },
      { id: 'close-balances', q: 'Will closing my account affect my outstanding wallet balances?', a: (f) => `<p>Your balances need to be settled before your account is closed. You can withdraw your Spending and Earnings balances to a bank account in your name first (minimum ${f.minWithdrawal}; paid ${f.payoutTimeText}). Money you owe SplitRush must also be cleared.</p>` },
      { id: 'close-pending', q: 'What happens to pending earnings and unresolved disputes if I close my account?', a: () => `<p>They have to finish first. Pending earnings are released on their normal schedule, once the member's period has ended and there's no open case, and open cases must be decided. We can close your account after that. Transaction and case records are kept as the law requires.</p>` },
    ],
  },
];

// Resolve shared answers and build each question with its HTML answer.
function categories(f, site) {
  return CATEGORIES.map((c) => ({
    ...c,
    items: c.items.map((item) => {
      const it = item.ref ? { id: item.ref, ...SHARED[item.ref] } : item;
      return { id: it.id, q: it.q, html: it.a(f, site), shared: Boolean(item.ref) };
    }),
  }));
}

const bySlug = (slug) => CATEGORIES.find((c) => c.slug === slug) || null;

module.exports = { categories, bySlug, CATEGORY_SLUGS: CATEGORIES.map((c) => c.slug) };
