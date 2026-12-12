import re, json
words=[]; seen=set()
for line in open('/tmp/en1.txt', encoding='utf-8'):
    p=line.split()
    if len(p)!=2: continue
    w=p[0]
    if not re.fullmatch(r'[a-z]{2,18}', w) or w in seen: continue
    seen.add(w); words.append(w)
    if len(words)>=20000: break

# 史地政 + 地理学科的英文学术词：通用词表里排得太靠后，但这一类笔记里出现频率很高，
# 直接插到中段（rank 3500 附近）—— 既不会被当成生僻词误纠，也能在纠错时压过同距离的通用词。
SCHOOL = """feudal taxation nationalism imperialism proletariat bourgeoisie subsistence irrigation urbanization
industrialization longitude latitude renaissance habsburg bourbon tsar serf manor guild mercantile
aristocracy oligarchy bureaucracy autocracy theocracy meritocracy sovereignty legitimacy hegemony
insurgency armistice armistice conscription mobilization demobilization annexation secession plebiscite
referendum coalition faction partisanship patronage constituency legislature judiciary executive
amendment ratification statute ordinance decree edict mandate referendum tariff embargo quota subsidy
deficit surplus inflation deflation recession depression stagflation liquidity currency exchange
monopoly oligopoly cartel conglomerate entrepreneur capitalism socialism communism liberalism
conservatism radicalism populism federalism separatism isolationism multilateral bilateral
diplomacy envoy ambassador consulate protocol accord memorandum communique sanction retaliation
topography elevation contour tributary confluence estuary lagoon strait isthmus archipelago atoll
dune moraine glacier permafrost tundra steppe savanna prairie moor marsh swamp wetland
aquifer watershed catchment precipitation evaporation condensation humidity aridity drought
monsoon cyclone typhoon hurricane tornado blizzard avalanche erosion sedimentation weathering
alluvium loess karst cavern fault epicenter epicentre magnitude seismic volcanic magma basalt
granite limestone sandstone shale loam humus arable pastoral nomadic transhumance shifting
cultivation plantation enclosure fallow rotation fertilizer pesticide irrigation drainage
reclamation deforestation afforestation desertification salinization eutrophication biodiversity
ecosystem habitat corridor endemic invasive sustainable renewable depletion scarcity abundance
demographic census fertility mortality morbidity cohort diaspora emigration immigration assimilation
acculturation segregation apartheid caste mobility stratification proletarian agrarian pastoralist
merchant artisan peasant tenant landlord vassal fief suzerainty tributary protectorate dominion
commonwealth federation confederation union autonomy devolution decentralization centralization
""".split()
extra=[w.lower() for w in SCHOOL if re.fullmatch(r'[a-z]{2,18}', w.lower())]
pos=min(3500, len(words))
ins=[w for w in dict.fromkeys(extra) if w not in seen]
words = words[:pos] + ins + words[pos:]
# 去重保序
final=[]; s2=set()
for w in words:
    if w in s2: continue
    s2.add(w); final.append(w)
print('补充', len(ins), '总词数', len(final), '字符', len(' '.join(final)))
data=' '.join(final)
out=("/* InkBoard - en-dict.js\n"
     " * 英文纠错词表：%d 个词，从高频到低频排列，下标即\"这个词有多常见\"。\n"
     " * 另有一段史地政/地理学科词插在中段 —— 通用词表把 feudal、urbanization 这类排到两万名之外，\n"
     " * 但那正是这本笔记里天天出现的词，排在后面会输给同距离的通用词。\n"
     " * 由 scripts/gen-en-dict.py 生成（来源 hermitdave/FrequencyWords 2018 en_50k），别手改。\n"
     " */\n"
     "window.IB = window.IB || {};\n"
     "IB.enDict = %s;\n" % (len(final), json.dumps(data)))
open('InkBoard/src/js/en-dict.js','w').write(out)
print('文件字节', len(out))
