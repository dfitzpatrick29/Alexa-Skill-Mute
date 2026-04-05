/**
 * Alexa Mute Toggle Skill
 *
 * Invocation: "Alexa, open [your skill name]"
 * Usage: Say your secret password to mute. Say it again to unmute.
 *
 * Environment Variables (set in Alexa-hosted Lambda console):
 *   SECRET_PASSWORD   - The phrase that triggers mute/unmute (default: "open sesame")
 *   SILENCE_AUDIO_URL - HTTPS URL to a silent MP3/AAC file you host (e.g., in S3)
 *                       Must be served over HTTPS. Used for the AudioPlayer mute approach.
 *                       Generate a silent file: ffmpeg -f lavfi -i anullsrc -t 3600 -q:a 9 -acodec libmp3lame silence.mp3
 *   DEFAULT_VOLUME    - Volume to restore on unmute (0-100, default: 50) [informational only]
 *
 * How muting works:
 *   - TRUE mute (requires SILENCE_AUDIO_URL): Plays a silent audio loop via AudioPlayer,
 *     which occupies the audio channel and suppresses TTS output from other interactions.
 *   - FALLBACK (no SILENCE_AUDIO_URL): Tracks state only. The skill confirms "Muted"
 *     and ends the session; subsequent skill invocations will be silent until unmuted.
 *
 * For hardware-level volume control across ALL Alexa interactions, you would need
 * to add the Smart Home skill interface and use Alexa.Speaker directives — that is
 * outside the scope of a pure custom skill.
 */

'use strict';

const Alexa = require('ask-sdk-core');
const { S3PersistenceAdapter } = require('ask-sdk-s3-persistence-adapter');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const SECRET_PASSWORD = (process.env.SECRET_PASSWORD || 'open sesame').toLowerCase().trim();
const SILENCE_AUDIO_URL = process.env.SILENCE_AUDIO_URL || null;
const SKILL_NAME = 'Mute Control';

// S3 bucket is automatically provided by Alexa-hosted skills
const persistenceAdapter = new S3PersistenceAdapter({
  bucketName: process.env.S3_PERSISTENCE_BUCKET,
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Normalize spoken text for comparison: lowercase, collapse whitespace,
 * strip leading/trailing punctuation that ASR may add.
 */
function normalize(text) {
  return (text || '')
    .toLowerCase()
    .trim()
    .replace(/[.,!?]+$/, '')
    .replace(/\s+/g, ' ');
}

/**
 * Build an AudioPlayer.Play directive that loops a silent audio file.
 * Alexa requires HTTPS URLs for audio content.
 */
function buildSilentPlayDirective(token = 'mute-silence') {
  return {
    type: 'AudioPlayer.Play',
    playBehavior: 'REPLACE_ALL',
    audioItem: {
      stream: {
        url: SILENCE_AUDIO_URL,
        token,
        offsetInMilliseconds: 0,
      },
      metadata: {
        title: 'Muted',
        subtitle: 'Say the password to unmute',
      },
    },
  };
}

/**
 * Build an AudioPlayer.Stop directive.
 */
function buildStopDirective() {
  return { type: 'AudioPlayer.Stop' };
}

/**
 * Load persistent attributes with safe defaults.
 */
async function loadAttributes(attributesManager) {
  const attrs = await attributesManager.getPersistentAttributes();
  return {
    isMuted: attrs.isMuted || false,
    audioToken: attrs.audioToken || null,
  };
}

// ---------------------------------------------------------------------------
// Request Handlers
// ---------------------------------------------------------------------------

/**
 * LaunchRequest — skill opened without a specific utterance.
 */
const LaunchRequestHandler = {
  canHandle(handlerInput) {
    return Alexa.getRequestType(handlerInput.requestEnvelope) === 'LaunchRequest';
  },
  async handle(handlerInput) {
    const { isMuted } = await loadAttributes(handlerInput.attributesManager);

    const speakOutput = isMuted
      ? 'Device is muted. Say the password to unmute.'
      : 'Ready. Say the password.';

    return handlerInput.responseBuilder
      .speak(speakOutput)
      .reprompt(speakOutput)
      .withShouldEndSession(false)
      .getResponse();
  },
};

/**
 * PhraseIntent — fires when the user says any phrase after skill launch.
 * The AMAZON.SearchQuery slot captures whatever the user says.
 */
const PhraseIntentHandler = {
  canHandle(handlerInput) {
    return (
      Alexa.getRequestType(handlerInput.requestEnvelope) === 'IntentRequest' &&
      Alexa.getIntentName(handlerInput.requestEnvelope) === 'PhraseIntent'
    );
  },
  async handle(handlerInput) {
    const spokenPhrase = Alexa.getSlotValue(handlerInput.requestEnvelope, 'phrase');

    if (!spokenPhrase) {
      return handlerInput.responseBuilder
        .speak("I didn't catch that. Please say the password.")
        .reprompt('Please say the password.')
        .withShouldEndSession(false)
        .getResponse();
    }

    const normalizedInput = normalize(spokenPhrase);

    if (normalizedInput !== SECRET_PASSWORD) {
      console.log(`Wrong password attempt: "${normalizedInput}"`);
      // Deliberately vague — don't confirm or deny what the password is
      return handlerInput.responseBuilder
        .speak("That's not right. Please try again.")
        .reprompt('Please say the password.')
        .withShouldEndSession(false)
        .getResponse();
    }

    // --- Password matched: toggle mute state ---
    const attributesManager = handlerInput.attributesManager;
    const attrs = await loadAttributes(attributesManager);
    const { isMuted } = attrs;

    let speakOutput;
    const responseBuilder = handlerInput.responseBuilder;

    if (!isMuted) {
      // ---- MUTING ----
      console.log('Password matched — muting device');
      attrs.isMuted = true;

      if (SILENCE_AUDIO_URL) {
        // Play a silent audio loop to occupy the audio channel
        const token = `mute-${Date.now()}`;
        attrs.audioToken = token;
        speakOutput = 'Muted.';
        responseBuilder
          .speak(speakOutput)
          .addDirective(buildSilentPlayDirective(token))
          .withShouldEndSession(true); // AudioPlayer keeps session alive implicitly
      } else {
        // No audio URL — state-only mute with silent session end
        speakOutput = 'Muted.';
        responseBuilder
          .speak(speakOutput)
          .withShouldEndSession(true);
      }
    } else {
      // ---- UNMUTING ----
      console.log('Password matched — unmuting device');
      attrs.isMuted = false;
      attrs.audioToken = null;
      speakOutput = 'Unmuted.';

      responseBuilder
        .speak(speakOutput)
        .addDirective(buildStopDirective())
        .reprompt('Say the password to mute again.')
        .withShouldEndSession(false);
    }

    attributesManager.setPersistentAttributes(attrs);
    await attributesManager.savePersistentAttributes();

    return responseBuilder.getResponse();
  },
};

/**
 * AudioPlayer event handlers — required when AudioPlayer interface is enabled.
 * These keep the silent loop playing by re-queueing on PlaybackNearlyFinished.
 */
const AudioPlayerEventHandler = {
  canHandle(handlerInput) {
    return Alexa.getRequestType(handlerInput.requestEnvelope).startsWith('AudioPlayer.');
  },
  async handle(handlerInput) {
    const requestType = Alexa.getRequestType(handlerInput.requestEnvelope);
    console.log('AudioPlayer event:', requestType);

    if (requestType === 'AudioPlayer.PlaybackNearlyFinished') {
      // Re-queue the silence to loop indefinitely
      const { audioToken } = await loadAttributes(handlerInput.attributesManager);
      if (SILENCE_AUDIO_URL && audioToken) {
        return handlerInput.responseBuilder
          .addDirective({
            type: 'AudioPlayer.Play',
            playBehavior: 'ENQUEUE',
            audioItem: {
              stream: {
                url: SILENCE_AUDIO_URL,
                token: audioToken,
                expectedPreviousToken: audioToken,
                offsetInMilliseconds: 0,
              },
            },
          })
          .getResponse();
      }
    }

    if (requestType === 'AudioPlayer.PlaybackFailed') {
      const error = handlerInput.requestEnvelope.request.error;
      console.error('AudioPlayer playback failed:', JSON.stringify(error));
      // Clear muted state so the user isn't stuck
      const attributesManager = handlerInput.attributesManager;
      const attrs = await loadAttributes(attributesManager);
      attrs.isMuted = false;
      attrs.audioToken = null;
      attributesManager.setPersistentAttributes(attrs);
      await attributesManager.savePersistentAttributes();
    }

    // All other AudioPlayer events (PlaybackStarted, PlaybackStopped, etc.) — no response needed
    return handlerInput.responseBuilder.getResponse();
  },
};

/**
 * PlaybackControllerHandler — handles transport controls (play/pause buttons on Echo devices).
 */
const PlaybackControllerHandler = {
  canHandle(handlerInput) {
    return Alexa.getRequestType(handlerInput.requestEnvelope).startsWith('PlaybackController.');
  },
  handle(handlerInput) {
    console.log('PlaybackController event:', Alexa.getRequestType(handlerInput.requestEnvelope));
    return handlerInput.responseBuilder.getResponse();
  },
};

const HelpIntentHandler = {
  canHandle(handlerInput) {
    return (
      Alexa.getRequestType(handlerInput.requestEnvelope) === 'IntentRequest' &&
      Alexa.getIntentName(handlerInput.requestEnvelope) === 'AMAZON.HelpIntent'
    );
  },
  handle(handlerInput) {
    return handlerInput.responseBuilder
      .speak('Say the secret password to mute or unmute the device.')
      .reprompt('Say the password.')
      .withShouldEndSession(false)
      .getResponse();
  },
};

const CancelAndStopIntentHandler = {
  canHandle(handlerInput) {
    return (
      Alexa.getRequestType(handlerInput.requestEnvelope) === 'IntentRequest' &&
      (Alexa.getIntentName(handlerInput.requestEnvelope) === 'AMAZON.CancelIntent' ||
        Alexa.getIntentName(handlerInput.requestEnvelope) === 'AMAZON.StopIntent')
    );
  },
  async handle(handlerInput) {
    // If muted via AudioPlayer, stop it when user explicitly cancels
    const { isMuted } = await loadAttributes(handlerInput.attributesManager);
    const responseBuilder = handlerInput.responseBuilder.speak('Goodbye.').withShouldEndSession(true);
    if (isMuted && SILENCE_AUDIO_URL) {
      responseBuilder.addDirective(buildStopDirective());
    }
    return responseBuilder.getResponse();
  },
};

const FallbackIntentHandler = {
  canHandle(handlerInput) {
    return (
      Alexa.getRequestType(handlerInput.requestEnvelope) === 'IntentRequest' &&
      Alexa.getIntentName(handlerInput.requestEnvelope) === 'AMAZON.FallbackIntent'
    );
  },
  handle(handlerInput) {
    return handlerInput.responseBuilder
      .speak("I didn't recognize that. Please say the password.")
      .reprompt('Say the password.')
      .withShouldEndSession(false)
      .getResponse();
  },
};

const SessionEndedRequestHandler = {
  canHandle(handlerInput) {
    return Alexa.getRequestType(handlerInput.requestEnvelope) === 'SessionEndedRequest';
  },
  handle(handlerInput) {
    const { reason, error } = handlerInput.requestEnvelope.request;
    console.log('Session ended, reason:', reason);
    if (error) {
      console.error('Session ended with error:', JSON.stringify(error));
    }
    return handlerInput.responseBuilder.getResponse();
  },
};

// ---------------------------------------------------------------------------
// Error Handler
// ---------------------------------------------------------------------------

const GlobalErrorHandler = {
  canHandle() {
    return true;
  },
  handle(handlerInput, error) {
    console.error('Unhandled error:', error.message);
    console.error('Stack:', error.stack);
    console.error('Request:', JSON.stringify(handlerInput.requestEnvelope, null, 2));

    return handlerInput.responseBuilder
      .speak('Sorry, something went wrong. Please try again.')
      .reprompt('Please say the password.')
      .getResponse();
  },
};

// ---------------------------------------------------------------------------
// Interceptors
// ---------------------------------------------------------------------------

const RequestLogInterceptor = {
  process(handlerInput) {
    const requestType = Alexa.getRequestType(handlerInput.requestEnvelope);
    console.log(`[REQUEST] type=${requestType}`);
  },
};

const ResponseLogInterceptor = {
  process(handlerInput, response) {
    console.log('[RESPONSE]', JSON.stringify(response, null, 2));
  },
};

// ---------------------------------------------------------------------------
// Skill Builder
// ---------------------------------------------------------------------------

exports.handler = Alexa.SkillBuilders.custom()
  .addRequestHandlers(
    AudioPlayerEventHandler,       // Must be first — handles all AudioPlayer.* types
    PlaybackControllerHandler,
    LaunchRequestHandler,
    PhraseIntentHandler,
    HelpIntentHandler,
    CancelAndStopIntentHandler,
    FallbackIntentHandler,
    SessionEndedRequestHandler,
  )
  .addErrorHandlers(GlobalErrorHandler)
  .addRequestInterceptors(RequestLogInterceptor)
  .addResponseInterceptors(ResponseLogInterceptor)
  .withPersistenceAdapter(persistenceAdapter)
  .withApiClient(new Alexa.DefaultApiClient())
  .lambda();
