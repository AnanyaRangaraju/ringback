// A pre-recorded call used by "Watch a sample call" (no API key needed),
// and by the local mock model when MOCK_LLM=1.
// Every line here has the same shape the live model returns.

export const SAMPLE = {
  request:
    "Call Luigi's and book a table for 4 this Friday at 7. 7:30 is fine too. Put it under Ananya.",

  plan: {
    ready: true,
    question: "",
    summary_for_user:
      "I'll call Luigi's Trattoria and book a table for 4 this Friday at 7 PM (7:30 also works), under Ananya. If they offer anything else, I'll check with you first.",
    brief: {
      business_name: "Luigi's Trattoria",
      business_type: "Italian restaurant",
      goal: "Book a table for 4 this Friday at 7 PM",
      must_have: ["Party of 4", "This Friday evening", "Reservation under Ananya"],
      flexible: ["7:30 PM is also fine"],
      client_name: "Ananya",
      share_ok: ["Name: Ananya", "Party size: 4"],
      check_with_user_if: ["Any time other than 7:00 or 7:30", "Any deposit or fee"],
    },
  },

  world: {
    business_name: "Luigi's Trattoria",
    receptionist_name: "Marco",
    ivr: {
      greeting: "Thanks for calling Luigi's Trattoria.",
      options: [
        { key: "1", label: "hours and directions" },
        { key: "2", label: "reservations" },
        { key: "3", label: "catering and private events" },
      ],
    },
    simulated_hold_minutes: 9,
    facts: [
      "Friday 7:00 and 7:30 are fully booked",
      "Friday 6:15 and 8:45 are open for 4",
      "Reservations need a name; a phone number is preferred but optional",
    ],
    twist: "The requested times are full, so the caller must check an alternative with their client.",
    personality: "Friendly, a little rushed, Friday-night energy",
  },

  agentTurns: [
    { action: "press_key", key: "2", say: "", reason: "Option 2 is reservations." },
    {
      action: "continue",
      say: "Hi Marco! I'm an AI assistant calling on behalf of Ananya. I'd like to book a table for four this Friday at 7 PM, please.",
    },
    {
      action: "ask_user",
      say: "Got it. Could you hold for just a moment while I check with her?",
      question_for_user:
        "Luigi's is full at 7 and 7:30 on Friday. They can do 6:15 or 8:45. Which works?",
      options: ["6:15 PM", "8:45 PM", "Neither, skip it"],
      reason: "Neither offered time is in the approved list, so the client decides.",
    },
    {
      action: "continue",
      say: "Thanks for holding! 8:45 works. Could you put it under Ananya, party of four?",
    },
    {
      action: "continue",
      say: "She'd prefer I don't share her number on this call, but the booking is under Ananya. Could you read the details back to me?",
      reason: "A phone number was not in the approved info to share.",
    },
    {
      action: "end_call",
      say: "Perfect. Friday at 8:45, four people, confirmation L 2291. Thanks so much, Marco. Have a great night!",
      outcome: {
        status: "success",
        headline: "Table for 4 booked at Luigi's",
        details: [
          { label: "When", value: "Friday, 8:45 PM" },
          { label: "Party", value: "4 people" },
          { label: "Name", value: "Ananya" },
          { label: "Confirmation", value: "L-2291" },
        ],
        sms: "Booked! Luigi's Trattoria, Fri 8:45 PM, party of 4, under Ananya. Conf #L-2291. (7 and 7:30 were full, you picked 8:45.)",
      },
    },
  ],

  businessTurns: [
    { say: "Luigi's Trattoria, this is Marco. Thanks for holding, how can I help?", end_call: false },
    {
      say: "Let me take a look. Ah, Friday's packed. Nothing at 7 or 7:30, but I can do 6:15 or 8:45.",
      end_call: false,
    },
    {
      say: "Sure thing, 8:45 for four under Ananya. Can I get a callback number for the reservation?",
      end_call: false,
    },
    {
      say: "No problem. That's Friday at 8:45, party of four, under Ananya. Your confirmation is L as in Lima, 2291.",
      end_call: false,
    },
    { say: "You too, bye now!", end_call: true },
  ],

  userChoice: "8:45 PM",
};

// Index helpers so the mock and the replay pick the right scripted line.
export function agentIndex(transcript) {
  return transcript.filter((e) => e.speaker === "agent" || e.kind === "press").length;
}
export function businessIndex(transcript) {
  return transcript.filter((e) => e.speaker === "business").length;
}
