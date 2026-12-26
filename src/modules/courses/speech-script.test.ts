import { describe, expect, it } from 'vitest';
import { partClips } from './speech-script.js';

// Inputs and expected clips come from the frontend player code (splitAtCues → spokenFromShown → sentenceGroups → speechText).
const en = { title: 'The Regression Equation', content: 'Simple linear regression models the relationship using a straight line: ŷ = b₀ + b₁x.\n\n- **ŷ (Prediction)**: The estimated exam score.\n- **x (Input)**: Hours studied. ' + 'More words here to make it long. '.repeat(14), question: 'What does the slope tell us?', visuals: [{}], diagramFocus: { cues: [{ at: 0 }, { at: 90 }] } };
const ar = { title: 'المعادلة', content: 'نَرْسُمُ خَطّاً عَبْرَ ٣ نِقَاطٍ، وَالمَيْلُ يُسَاوِي 2.5 تَقْرِيباً. هَلْ تَعْرِفُ مَا هُوَ AI؟', question: null, visuals: [], diagramFocus: null };

const expected = {"en":["The Regression Equation","Simple linear regression models the relationship using a straight line: ŷ = b₀ + b₁x.","ŷ (Prediction): The estimated exam score.\nx (Input): Hours studied. More words here to make it long. More words here to make it long. More words here to make it long. More words here to make it long. More words here to make it long. More words here to make it long. More words here to make it long. More words here to make it long. More words here to make it long. More words here to make it long. More words here to make it long.","More words here to make it long. More words here to make it long. More words here to make it long.\n\nWhat does the slope tell us?"],"ar":["نَرْسُمُ خَطّاً عَبْرَ ثلاثة نِقَاطٍ، وَالمَيْلُ يُسَاوِي اثنان فاصلة خمسة تَقْرِيباً. هَلْ تَعْرِفُ مَا هُوَ إيه آي؟"]} as const;

describe('partClips', () => {
  it('produces the clip texts the player requests', () => {
    expect(partClips(en, 'en')).toEqual(expected.en);
    expect(partClips(ar, 'ar')).toEqual(expected.ar);
  });

  it('skips messages that carry the learner name', () => {
    expect(partClips({ ...ar, content: 'Hi {{name}}' }, 'en')).toEqual([]);
  });
});
