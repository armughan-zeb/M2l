from PIL import Image
import os, glob
src='/home/hatch/workspace/explainer-video/docs/cards'
dst='/home/hatch/workspace/M2l/explainer-video/previews'
os.makedirs(dst, exist_ok=True)
for f in sorted(glob.glob(src+'/*.webp')):
    im=Image.open(f); n=getattr(im,'n_frames',1)
    idx=[int(n*x) for x in (0.1,0.4,0.7,0.95)]
    tiles=[]
    for i in idx:
        im.seek(min(i,n-1)); tiles.append(im.convert('RGB').resize((480,270)))
    sheet=Image.new('RGB',(964,544),'black')
    for k,t in enumerate(tiles): sheet.paste(t,((k%2)*482,(k//2)*272))
    sheet.save(os.path.join(dst,os.path.basename(f)),'WEBP',quality=62,method=6)
print(len(glob.glob(dst+'/*.webp')))
