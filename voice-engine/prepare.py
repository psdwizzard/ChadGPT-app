"""Build only: localize Pocket's English config, encode Bray, trim the runtime."""
from pathlib import Path
import sys
import sysconfig
import wave

import yaml

root = Path.cwd()
site = Path(sysconfig.get_path('purelib'))
pocket = site / 'pocket_tts'

# The upstream CLI supports remote configs and models. Our locked wheel only
# needs file paths. Remove the network code rather than relying on a cache hit.
utils = pocket / 'utils/utils.py'
source, marker, _ = utils.read_text('utf-8').partition('def download_if_necessary(')
assert marker and 'from huggingface_hub import hf_hub_download' in source
source = source.replace('import requests\n', '').replace('from huggingface_hub import hf_hub_download\n', '')
utils.write_text(source + '''def download_if_necessary(file_path: str) -> Path:
    if "://" in file_path:
        raise ValueError("Only local files are supported.")
    return Path(file_path)
''', 'utf-8')

# No resampler, debugging WAV writer or sentencepiece needed by the app: all
# custom samples arrive as 24 kHz mono PCM and English uses a JSON tokenizer.
def lazy_import(file, statement, *sites):
    path = pocket / file
    source = path.read_text('utf-8')
    assert source.count(statement) == 1
    source = source.replace(statement, '')
    for where in sites:
        assert source.count(where) == 1
        indent = where[:len(where) - len(where.lstrip())]
        source = source.replace(where, indent + statement + '\n' + where)
    path.write_text(source, 'utf-8')


lazy_import('models/tts_model.py', 'import scipy.io.wavfile', '        scipy.io.wavfile.write(')
lazy_import('data/audio_utils.py', 'from scipy.signal import resample_poly', '        resampled_np = ')
lazy_import('modules/text_conditioner.py', 'import sentencepiece', '        self.sp = ', '    sp = sentencepiece.')

# Inference always runs eagerly. The graph-break decorator alone imports all
# of Dynamo and its symbolic algebra/compiler dependencies at startup.
attention = pocket / 'modules/attention.py'
source = attention.read_text('utf-8')
assert source.count('@torch.compiler.disable') == 1
attention.write_text(source.replace('@torch.compiler.disable\n', ''), 'utf-8')

config = yaml.safe_load((pocket / 'config/english.yaml').read_text('utf-8'))
config['weights_path'] = 'model.safetensors'
del config['weights_path_without_voice_cloning']
config['flow_lm']['lookup_table']['tokenizer_path'] = 'tokenizer.json'
(root / 'english.yaml').write_text(yaml.safe_dump(config), 'utf-8')

from pocket_tts import TTSModel, export_model_state
from scipy.signal import resample_poly
import numpy as np
import torch

model = TTSModel.load_model(config=root / 'english.yaml')
assert model.has_voice_cloning and model.sample_rate == 24000 and torch.version.cuda is None
with wave.open(sys.argv[1], 'rb') as wav:
    assert (wav.getsampwidth(), wav.getnchannels(), wav.getframerate()) == (4, 1, 44100)
    pcm = np.frombuffer(wav.readframes(-1), '<i4').astype('float32') / 2147483648.0
samples = torch.from_numpy(resample_poly(pcm, 80, 147)).unsqueeze(0)
export_model_state(model.get_state_for_audio_prompt(samples), root / 'voices/bray.safetensors')
