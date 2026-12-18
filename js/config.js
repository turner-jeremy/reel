// Site-wide settings. Edit these, commit, and the live site updates.
export const CONFIG = {
  // Optional "Send to" button. Set this to an upload page (for example a OneDrive
  // "Request files" link) to add a "Send to <recipientName>" button to each file.
  // Leave it empty for a general public tool: the button and its wording disappear.
  uploadUrl: 'https://plcperth-my.sharepoint.com/:f:/g/personal/jeremy_turner_plc_wa_edu_au/IgCSxmqSrjEoSoDLD4bG3vBpAXA5lS2Mw6cF91FlnC4dAUk',
  // Name shown on the send button: "Send to Mr Turner".
  recipientName: 'Mr Turner',
  // Email for the "Stuck? Ask Mr Turner" tip. Leave empty to show the tip without a link.
  contactEmail: 'jeremy.turner@plc.wa.edu.au',

  // Defaults for the technician settings (users can change them; saved per browser).
  defaults: {
    targetLufs: -18,
    ceilingDbtp: -1,
    format: 'wav', // 'wav' | 'aiff'
    bitDepth: 24, // 16 | 24
    sampleRate: 48000, // 44100 | 48000
    silenceDb: -50, // anything quieter than this at the start/end is trimmed
    manualFadeOut: 3, // seconds of fade when the end point is moved in by hand
    manualFadeIn: 0.5, // seconds of fade when the start point is moved in by hand
  },
};
