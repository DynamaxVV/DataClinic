import { escapeHtml, serializeEmbeddedJson } from "../../replay/template.js";

export interface StudioTemplateOptions {
  title?: string;
  sessionToken?: string;
}

const STUDIO_LOGO_DATA_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAYAAAD0eNT6AAAQAElEQVR4nOzdDZCddX0v8N9zdpOAkJcNIWYTKEbBbAIFIcq906vW8V06F71Xqa12sFr7YjvKHdtbLdYZZqy2taP3UqfqbWu13GJfsPciM9dWvXot2k4vChULyUZQQEg2DSGbhPIi2T3/Ps8mtDEJ2XN2z9l9nvP/fGYy5xA2k33OyT7f7/n9n5dWAADZaQUAkB0FAAAypAAAQIYUAADIkAIAABlSAAAgQwoAAGRoOGicPXvuWNf6fnHO8FDrrNQaWp/a06NFFGujVZwRKVZHESsjpRXll55W/jq1iFiaIpaEwgfMrl3uMw6V+4wnyuePlb8eiaI4WO5bDpT7ln3RTg+lSHuK1tBE0Z7eNTXdfqC9LN23du0Fu4NGKYLa2nf/+IUxlC4oWsXm8odvrPwhPK8M9nPjcLAD1ElVFO4u91F3lckyntppe0wXd6w+e+xbQS0pADWx73vbLiiWti4tUjyvbN5bI9LF5dtjQgM0XJoq92X/UIbNramIr6cn2res/qEtdwSLTgFYJPt3brskFcWLotV6QdmYn1/+1poAyMPeclrwtWi3v1qk9JVVG7bcFiw4BWCB7Nq1Y80pkV5ZFPHycv3sZeWa/boAoFzhTLvLfeIXU4ovPB7FX69fv2lv0HcKQB/t3z2+sRznX17+6768/M8XBwCd+HKZTjeVAXXTqnVj9wR9oQD0WHWE/pL20isiTb+ufHlfGADMQ7o5iqHPHGo9cYMzDXpLAeiR/RPjV6Qi3lB+2n9NANB7RdxYpPj0qtGxG4J5UwDm4eDO8U1TrXhzua5/ZRn8owFA/xUxkVJcN9yOT67YMLYjmBMFYA72Tey4rCjSz/q0D7DIyqlASsUfrB7d9LmgKwpAFyZ3j7+lDP1fjJnz9AGokVvLRPvoyLqxPwo6ogB0oAz+q8rgv6p8ujEAqLN7ymS7tiwC1wYnpQCcxEO7tr+z1SreWYb/hgCgOYrY2W6nD5+xfvOHgxNSAE5g38T428oX5l3l03MCgCa7L0X89urRsY8FP0ABOMqRU/neU37ivygAGBxF3F6keL9TCP+NAlA6MLHj0ulI15QvxqsCgIFVTgP+aiiKa1aObrolMpd1AXjwwfHlw9PxviMH+AGQiyKunRqK95555tjDkalsC8DkxPafjqL4gAv4AGSqiIlI6eqR0c2figxlVwAO3L/tvPaS1gddxAeAGUXc2DrU/tWVZ2+5KzKSVQGY3L397UUUH0oplgQAHFEUcShF+uWRdZs/EpnIogCU4/5nlO/utUduywsAJ1bETeWywFXlssC9MeAGvgBMTmy7MorWR8rwXxEAMJsiDkZqv31kdMt1McAGugDsmxj/WLmBvxAA0KUU8fHVo2NviwE1kAVg/85tl6RW6/fDTXsAmJ9bi3b751Zt2HJbDJiBKwDV6X1F0frDlNJQAMA8FUUxnVL7rYN2umArBkg58v9g+VZ9UvgD0CuHM6X45OGMGRwDMQE4ckW/65zbD0BfFXHj1FBcOQhXEGx8AXh44q7zp4rp693AB4AFUcTtw2nojctHz7szGqzRBeChXdtf3iqKPy2frg4AWDj72in95BnrN38hGqqxxwAc+KfxN5bh//kQ/gAsvNVVBlVZFA3VyAJQXdK33Y4/CQBYRFUWVZkUDdS4ArB/946rIxW/GwBQB2UmzWRTwzTqGIDJ3ePvixS/HgBQN0X8xsi6sfdGQzSmAJTt6jdTSu8OAKipoih+a9W6Tb8WDdCIAiD8AWiKppSA2h8DUI39hT8ATVFl1sySdc3VugAcPuDPmj8ADVNmV90PDKztEsDMaRWO9gegyYr0jpF1mz8SNVTLAlBdWMF5/gAMglYrfmrl08euj5qpXQE4cnnfzwcADIh2Sq+o22WDa1UAZm7sE9M3h8v7AjBY9g3H0AvrdAOh2hSAI7f0/aq7+gEwkIq4fWooXlCXWwnX5iyAMvyvE/4ADKwy42ayriZqUQD2TYx/sHxhXhMAMMjKrJvJvBpY9CWAyYntP11+G58MAMhGevPI6OZPxSJa1AKwf+e2S2Jo6JaU0lAAQCaKopiO6elLV23YclsskkVdAkit1u8LfwByU2VflYGxiBatAJRrIB8rH7YGAORp65EsXBSLsgQwObHtyrJ7/HEAQPbabxoZ3bLgZwcseAGYnNj+jHLx4/ZIsSIAIHdFHCzXBC4aGd18byyghV8CKIprhT8AHFFlYpWNC2xBC8DhO/zF5QEA/JsyG2cycgEt2BLAgfu3nZeWtO5MKZYEAPADiiIOFYfa5688e8tdsQAWbALQXtL6oPAHgBOrMrLKylggC1IAZq7251K/AHByZVYevkJu//V9CeDIXf52lBs1GgDAyRUxMTUUm/p918C+TwDK8H+f8AeADpWZOZOdfdbXCcCBiR2XtiP9/wAAutKK4t+tHN10S/RJXycA05GuCQCga/3O0L4VgP0T41eU44VXBQDQtSpDqyyNPulbAUhFvCcAgDnrZ5b2pQDsmxh/W6S4KACAuSuzdCZT+6AvBaAcW7wrAIB561em9rwAPLRr+zvLh3MCAOiFc45ka0/1vAC0WkXPv0kAyFk/srWnBWBy9/hV5XrFhgAAeqfM1pmM7aHeTgBS9PSbAwCO6HHG9qwAlM3kLeXDxgAA+mHjkaztid5NAFL8YgAA/dPDrO1JAdg3seOy8mFrAAD9tPVI5s5bTwpAUaSfDQCg73qVufO+G+DBneObplsxHgDAghhqx9iKDWM7Yh7mPQGYasWbAwBYML3I3nkXgKKIKwMAWEDpTTFP8yoAM7cpTDEaAMCCKaJYN99bBc+rAKQi3hAAwIKbbwbP+SDAPXvuWLdkengiAIBFcWhoanTt2gt2xxzMeQKwpL10XqMHAGB+5pPFc18CSNOvCwBg8cwji+e0BLB/9/jGlOK7AQAsqqKIZ65aN3ZPdGlOE4AUcXkAAIturpk8tyWApAAAQC3MMZO7XgLYtWvHmlOL9GAAALXwWCrOXL9+095u/kzXE4BTIr0yAIDamEs2d10AiiJeHgBAbcwlm7suACnSywIAqI25ZHNXBWD/zm2XVNcfDgCgNmbuDVBmdDd/pqsCkIriRQEA1E63Gd3dEkCr9YIAAOqny4we7uaLI6XnBwBQP11mdMcTgH3f23ZB+bAmAIA6WnMkqzvScQEolrYuDQCgtrrJ6s4LQIrnBQBQW91kdcfHAKSIrQEA1FY3Wd3FWQDp4gAAaqzzrO6oAOy7f/zCcrDQ3RkDAMACK4YPZ/bsOpsADKWOjyoEABZRh5ndUQEoWsXmAABqr9PM7mysn2IsAID66zCzO1sCKIrzAgCovw4zu8MJQDo3AID66zCzZ50A7NlzR3X739MCAGiC045k90nNWgBa3y/OCQCgMTrJ7lkLwPBQ66wAABqjk+yetQCk1tD6AAAao+ggu2cvAO3p0QAAGmO6g+ye9SyAIoq1AQA0RifZPft1AFrFGQEANEcH2T37dQBSrA4AoDk6yO7ZJwBFrAwAoDFSpFWzfU0HE4C0IgCAxigils/2NZ1cCthVAAGgWWbN7k4KwKkBADTJrNk96zEA5RhhaQAAjdFJds86AUgRSwIAaIxOsruTJYDZzxQAAOpk9pv9BQCQHQUAADKkAABAhhQAAMiQAgAAGVIAACBDCgAAZEgBAIAMKQAAkCEFAAAypAAAQIYUAADIkAIAABlSAAAgQwoAAGRoOOAkDj78cPy/v/m7uPe++6PdbkcdLVu2NLaMPTte9MIfiUGVUorPfeO2+PbOXXFoejrqaMnQUDx7w/q47LmXRFEUMai+9M1vxZ3fuz8eP3Qo6miofO03rnt6vPQ5F8aKpz0t4KnM+lM6OTGegiz96V/cGL/z3z4ah2q6ozvWszaeE1e/66q49LkXxyD5P1+/NX7jz26IBw8cjCZYs3JFvPcnrogfe97WGCR/P/7tuObTfx5375qIJlgyPBzv+fHXxk+9+EeDPI2Mjp004xUATui662+YCf8muu4TH4mLL7ogBkEV/lf9j09EE1378z8zMCXg1ru/E6//rQ9FE139+tfGW172kiA/sxUAxwBwnJ3lJ5ymhn/lQ//9YzEIqrH/+8pP/k1VTS2qbRgEv/kX/yua6gN//pfxwN6HAo6lAHCcz3/xK9Fkt//jtrhz245oumrNf29Dxv4nUi1ZVNvQdP94733xze/eE032uXKSBMdSADjOjru+E01313eavcOuVAf8NZ1tqIftD+wMOJazADjO1NRUNN0gbENdj/bvhm2oh6kB2AZ6zwQAADKkAABAhhQAAMiQAgAAGVIAACBDCgAAZEgBAIAMKQAAkCEFAAAypAAAQIYUAADIkAIAABlSAAAgQwoAAGRIAQCADCkAAJAhBQAAMqQAAECGFAAAyJACAAAZUgAAIEMKAABkSAEAgAwpAACQIQUAADKkAABAhhQAAMiQAgAAGVIAACBDCgAAZEgBAIAMKQAAkCEFAAAypAAAQIYUAADIkAIAABlSAAAgQwoAAGRIAQCADCkAAJAhBQAAMqQAAECGFAAAyJACAAAZUgAAIEMKAABkSAEAgAwpAACQIQUAADKkAABAhhQAAMiQAgAAGVIAACBDCgAAZEgBAIAMKQAAkCEFAAAypAAAQIYUAADIkAIAABlSAAAgQwoAAGRIAQCADCkAAJAhBQAAMqQAAECGFAAAyJACAAAZUgAAIEMKAABkSAEAgAwpAACQIQUAADKkAABAhoYDjnHqKadE0w3CNgD0kwkAx7nwgi3RdOdv2RQAPDUFgOO8+j++MlatWhlN9dIXvyCecc7ZAcBTUwA4zrJlS+OaX/+VaKKzzlof7/6VdwQAJ6cAcEIvedHz4xMf/3CjlgNe9YoXx//8xEfi6WvXBAAn5yBAntKlz704rv/U78Xd37kn7v3eA9GebkcdVROLzWPnxdozBT9ApxQAZnXuszbO/AJgcFgCAIAMKQAAkCEFAAAypAAAQIYUAADIkAIAABlSAAAgQwoAAGRIAQCADCkAAJAhBQAAMqQAAECGFAAAyJC7AQ6qlOKR8Ttj+uGDQTON7rwv/kP78WiyahsO3vJ30WQrv/vtxr8Pz9o7Maf3YWj5ijht7PyIoggGz6zv6uTEeAoa5cGb/jL2fvYz0X7i+wEwH62ly2LNq18XZ17+2qBZRkbHTprxJgADZtcf/l5M/s2XAqAXqg8Se264Pg7t2R3r3/pLweBwDMAAqYJf+AP9YP8yeBSAATL5pc8HQL/YxwwWBWBApKmpeOyeuwOgX6p9TLWvYTAoAAOi/f1mH6UMNIN9zeBQAAAgQwoAAGRIAQCADCkAAJAhBQAAMqQAAECGFAAAyJACAAAZUgAAIEMKAABkSAEAgAwpAACQIQUAADKkAABAhhQAAMiQAgAAGVIAACBDCgAAZEgBAIAMDQcDobXslADoN/uawWECMCCK4eE4deO5AdAv1T6m2tcwGBSAATLyklcE4KBHHgAADrJJREFUQL/YxwwWBWCAjPzoS2Z+AfSa/cvgMcsZMOvf+kuxZO262PvZz0T7ie8HwHy0li6LNa9+XZx5+WuDwVLM9gWTE+MpaJ6U4pHxO2P64YNBM332778e//ebt0eTvfQ5F8Wr//3zosn+dtt4/NnNX4smu/iZG+MtL+/+0/vQ8hVx2tj5ZVLMGhXU0Mjo2EnfOBOAQVX+wJ62+YKguSbu3xN/+60d0WTnbzgnVlz6I9FkBx5vx99+7RvRZCvWjDb+faD3HAMAABlSAAAgQwoAAGRIAQCADCkAAJAhBQAAMqQAAECGFAAAyJACAAAZUgAAIEMKAABkSAEAgAwpAACQIXcDZFb//Mij8eijj0bU9MbQraFWLD/99Fi2bGkA0BkFgKc0Obk/7v7uvXHg4MPRBOvWnhnPPu+ZsXSpIgAwGwWAE3rwwYfi9ju2RZPs3vNgHHz44dh68YXlNGBZAPDUHAPAcdrtdmzfcVc00aOPPR477vpuAHByCgDH2TXxT/HEoUPRVHse3BuPPvpYAPDUFACOc7Aha/4nUy0FAPDUHAPAcaanp6PppqfbAcBTMwEAgAwpAACQIQUAADKkAABAhhQAAMiQAgAAGVIAACBDCgAAZEgBAIAMKQAAkCEFAAAypAAAQIYUAADIkAIAABlSAAAgQwoAAGRIAQCADCkAAJAhBQAAMqQAAECGFAAAyJACAAAZUgAAIEMKAABkSAEAgAwpAACQIQUAADKkAABAhhQAAMiQAgAAGVIAACBDCgAAZEgBAIAMKQAAkCEFAAAypAAAQIYUAADIkAIAABlSAAAgQwoAAGRIAQCADCkAAJAhBQAAMqQAAECGFAAAyJACAAAZUgAAIEMKAABkSAEAgAwpAACQIQUAADKkAABAhhQAAMiQAgAAGVIAACBDCgAAZEgBAIAMKQAAkCEFAAAypAAAQIYUAADIkAIAABlSAAAgQwoAAGRIAQCADCkAAJAhBQAAMqQAAECGFAAAyJACAAAZUgAAIEMKAABkSAEAgAwpAACQoeGAYxStIpquVTR/G5YMDUXT2YZ6GB6AbaD3TAA4zvLTT4+mO+30p0XTPXvD+mg621APm8/aEHAsBYDjrF27Jpps5YrlsWL58mi6y557SZy5ckU01Zrye6+2oel++BnnxMXP3BhNdtnztgYcSwHgOKeecko8+9xnRlOd1+Dv/WhFuYzx6z9xRTTVe8vvvRiApZjKu3/8P0dTXf3618ZZa84IOJYCwAn90NkbYuzZz2rUWvrpT3tabH3OD8eqBn9qPtaPlZ/crv35n5n5NN0U1dSi+p5/bIA+dW4991nxJ7/yX+Lc9aPRFEuGh+OaN7w+3vKylwScyKx798mJ8RRka2pqKh7c+1A8+uhjkVI9/ym0Wq1Yvvz0OHOAP+VUr/3nvnFbfHvnrjg0PR11VB0sV62XV2P/QfnkfyJf+ua34s7v3R+PHzoUdTRUvvYb1z09XvqcC2PF05p/LAxzNzI6dtIfRAUAAAbQbAXAEgAAZEgBAIAMKQAAkCEFAAAypAAAQIYUAADIkAIAABlSAAAgQwoAAGRIAQCADCkAAJAhBQAAMqQAAECGFAAAyJACAAAZ6qQAtAMAaJJZs3vWAlBEHAoAoDE6ye5ZC0BZIZ4IAKAxUgfZ3ckE4LEAAJpk1uwejtk9EgBAk8ya3bMfBFgUBwMAaI4Osnv2ApDaBwIAaI4Us2Z3BxOA1r4AAJqjiFmze/YC0E4PBQDQHB1k96wFIEXaEwBAY3SS3bOfBtgamggAoDE6ye7ZC0B7elcAAI3RSXbPWgCmptsPBADQGJ1k9+yXAl6W7gsAoDE6ye4iOjA5Mf7P5cNpAQDU3SMjo2Onz/ZFndwOuLqi0N0BANRfh5ndWQFI6a4AAOqvw8zucAIQ4wEA1F+Hmd1RAUjttD0AgNrrNLM7mwBMF3cEAFB/HWZ2R2cBVCYnth8qv3w4AICaSlMjo5uXdPKVnU0AZhT/EABAjXWe1R0XgHJUcGsAALXVTVZ3XABSEV8PAKC2usnqzgvAE+1bAgCorW6yuuODACuTE+MPlg9rAgCom70jo2NndvrFXRwEGNXlBb8WAED9dJnR3RWAdvurAQDUT5cZ3VUBKFL6SgAAtdNtRnd1DEBl38T2iSKKdQEA1EKKtHv16ObRbv5Md0sAUTWG4osBANTGXLK56wKQUnwhAIDamEs2d10AHo/irwMAqI25ZHPXBWD9+k17y4cvBwBQB18+ks1d6boAzCjipgAAFt8cM3lOBaAIBQAA6mCumTynArBq3dg9EenmAAAWUbr5cCZ3b25LAJVi6DMBACyeeWTxnAvAodYTNwQAsGjmk8VzLgBr116wu1x4uDEAgIVXZvBMFs/R3JcAqr87xacDAFhw883gru8FcCz3BgCABVbExMi6sfUxD/OaABz5Lv44ACBYKCnFdTFP8y4Aw+34ZAAAC6YX2TvvArBiw9gOBwMCwAIpM3cme+epB0sA1Sii+IMAAPquV5k774MAnzQ5Mf6N8mFrAAD9cuvI6Nhzowd6MgGYUcRHAwDonx5mbc8mAJVyCvDd8mFjAAC9dk/56f+Z0SO9mwBUirg2AIDe63HG9nQCUJncPf5ApNgQAEBvFLFzZN3YWdFDvZ0AlNrt9OEAAHqmH9na8wlAZXJi/N7y4ZwAAObrvnLt/xnRYz2fAFRSxG8HADBv/crUvkwAKpO7x79ZftcXBQAwN0XcXq79Pyf6oC8TgEqR4v0BAMxZP7O0bxOAyr6J8c+Vf8GrAgDoSjn6/6vVo2OXRZ/0bQJQGYrimgAAutbvDO1rAVg5uukWFwcCgC6V2TmToX3U1wJQmRqK95YbMhEAwOzKzJzJzj7rewE488yxhyOlqwMAmF2ZmTPZ2Wd9PQjwaJO7x/93pHhNAAAnVsSNI+vG/lMsgL5PAP71LzrU/tWiiEMBABynysgqK2OBLFgBWHn2lrtSpF8OAOA4VUZWWRkLZMGWAJ5ULgV8ttzKywMAOKyIm8rR/6tjAS3YBOBfpXRVuaEHAwCImUyssnGBLXgBGBndfG+k9tsDAIgqE2eycYEt/AQgqhKw5boU8fEAgIxVWVhlYiyCBT8G4GiTE+PfKB+2BgDk59aR0bHnxiJZlAnAk4p2++eKopgOAMhIlX1VBsYiWtQCsGrDlttSar81ACAjVfZVGRiLaFELQGVkdPOnyjWQ3wkAyECVeVX2xSJb1GMAjuZSwQAMvAW81O9sFn0C8KSpobiyfGFuDwAYRGXGzWRdTdRmAlB5eOKu86di+uby6eoAgMGxbziGXrh89Lw7oyZqMwGoVC9MO6WfDAAYIFW21Sn8K7UqAJUz1m/+QqsVPxUAMACqTKuyLWqmdgWgsvLpY9dHkd4RANBkZZbNZFoN1bIAVEbWbf5IURTvCQBooCrDqiyLmqptAaisWrfpA1HEbwQANEmZXTMZVmO1OgvgqezfveM3U0rvDgCoufKT/2+V4f9rUXONKAAVJQCAumtK+FdqvQRwtJkX1HIAAHV1eOzfiPCvNGYC8KRyEnB1OQl4fwBATVQH/NV9zf9YjSsAlcnd298eqfjdAIDFVqR31Plo/6fSyAJQOfBP429st+NPAgAWSXWRn7qe5z+bxhwDcKzqBW+n9Iry6b4AgIW1r8qgpoZ/pbETgCfN3EComL4+UlwUANBvRdw+nIbeWLdr+3ersROAJ1VvwNRQvKC6x3IAQD+VWVNlTtPDv9L4CcDR9k2Mf7DcoP8aANBjKeJ3Vo+O/WoMiIEqAJXJie0/XRStP0wpDQUAzFNRFNMptd86Mrr5UzFAGr8EcKyZN2h6+tLy6a0BAPNza5Upgxb+lYGbABytXBL4WLmBvxAA0KVy5P/xcuT/thhQAzcBONrhN679prLmHAwA6MRMZrTfNMjhXxnoAlAZGd1yXaR0UfmG3hQAcDJVVpSZMZMdA26glwCOVV1CuIjiQynFkgCAI4oiDqVIv9zES/rO1cBPAI5WvbHFofb5rhkAwL8qM6HKhpzCv5LVBOBo1emCZeX7QKQYDQDyU8REOe6/ehCP8O9EVhOAo1Vv+NRQbCr/AVwbAOSl3PdXGZBr+FeynQAc7cDEjkunI11TvhivCgAGVor4q6Eorlk5uumWyJwCcJT9E+NXpCLe48ZCAAOmiNuLFO9fNTp2QzBDATiBfRPjbytfmHeVT88JAJrsvvJT/2+vHh37WPADFICTeGjX9ne2WsU7y4nAhgCgOYrY2W6nD5+xfvOHgxNSADowuXv8qrIEXFU+3RgA1Nk91QF+I+vGHOA9CwWgC2UReEtZBH6xfLo1AKiTW8tE+2gZ/H8UdEQBmIN9EzsuK4r0s2UZeE0AsHiKuDGl4g9Wj276XNAVBWAeDu4c3zTVijcXRVzpgkIACyNF2l3G1x8Pt+OTKzaM7QjmRAHokSOnEL7BVACgT6pL9qb4tFP5ekMB6LE9e+5Yt6S99IpI068rX94XBgDzkG6OYugzh1pP3LB27QW7g55RAPpo/+7xjSni8nIqcHn5ny8OADrx5eq2vGVA3bRq3dg9QV8oAAtk164da06J9MqiiJeX61cvK6JYFwDMrOmX+8QvphRfeDyKv16/ftPeoO8UgEWyf+e2S1JRvCharRdESs8vf2tNAORhbxTF16Ld/mqR0ldWbdhyW7DgFICa2Pe9bRcUS1uXFimel2auM5AuLt+e4QBotDRV7sv+oQybW1MRX09PtG9Z/UNb7ggWnQJQY/vuH78whtIFRavYXM7IxsrGfF45LTi3/F+nBUC9PFLuo+4u91F3lckyntppe0wXd6w+e+xbQS0pAA1UnWnQ+n5xzvBQ66zUGlqf2tOj5frZ2mgVZ5RFYXX5rq4sfwhXxOGicGr5Ji8tpwpLyuetADi5drnPOFTuM54onz8Wh4P9YLlvOVDuW/ZFOz1UrtnvKVpDE0V7etfUdPuB9rJ0nyP0m0cBAIAM+UQIABlSAAAgQwoAAGRIAQCADCkAAJAhBQAAMqQAAECG/gUAAP//Y1VrHgAAAAZJREFUAwCUE4V/HG4AFwAAAABJRU5ErkJggg==";

const STUDIO_STYLES = `:root {
  --bg: #f3f0e9;
  --surface: #fbfaf6;
  --face: #fffdf9;
  --surface-2: #f5f2eb;
  --surface-3: #ece8de;
  --ink: #1f1d1a;
  --ink-2: #47443e;
  --muted: #6f6a60;
  --edge: #1f1d1a;
  --line: #e5e0d5;
  --line-2: #d6d0c3;
  --a: #e8714f;
  --a-2: #d65d3b;
  --a-soft: #fde6dd;
  --a-ink: #b94a2a;
  --b: #2e9387;
  --b-soft: #d7eeea;
  --b-ink: #1e6e64;
  --c: #e0a030;
  --c-soft: #fbeecf;
  --c-ink: #94650f;
  --ok: #3f9a62;
  --ok-ink: #276e42;
  --ok-soft: #dcf1e3;
  --bad: #d6544a;
  --bad-ink: #a62f26;
  --bad-soft: #fbe1de;
  --code-bg: #24221f;
  --code-ink: #ebe5d9;
  --code-line: #2f2c28;
  --code-hl: #4a2a24;
  --radius: 14px;
  --radius-md: 10px;
  --radius-sm: 8px;
  --shadow: 0 1px 0 rgba(31, 29, 26, 0.05), 0 8px 24px -16px rgba(31, 29, 26, 0.22);

  /* Semantic aliases for operational panels */
  --surface-alt: var(--surface-2);
  --surface-hover: var(--surface-3);
  --border: var(--line);
  --border-strong: var(--line-2);
  --fg: var(--ink);
  --primary: var(--b);
  --primary-fg: #fffdf9;
  --accent-soft: var(--b-soft);
  --ok-bg: var(--ok-soft);
  --warn: var(--c-ink);
  --warn-bg: var(--c-soft);
  --bad-bg: var(--bad-soft);
  --info: var(--b-ink);
  --chart-before: rgba(111, 106, 96, 0.34);
  --chart-after: var(--ok);
  --chart-single: var(--b);
  --font-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --ease: cubic-bezier(0.22, 1, 0.36, 1);
}
:root[data-theme="dark"] {
  --bg: #171614;
  --surface: #211f1c;
  --face: #282522;
  --surface-2: #2f2c28;
  --surface-3: #393530;
  --ink: #f3efe6;
  --ink-2: #cec8bc;
  --muted: #9f988b;
  --edge: #e7e1d5;
  --line: #36322d;
  --line-2: #4a453e;
  --a: #f08261;
  --a-2: #e06d4a;
  --a-soft: #3a231c;
  --a-ink: #ffb59e;
  --b: #44b5a7;
  --b-soft: #173330;
  --b-ink: #84dfd4;
  --c: #ebb248;
  --c-soft: #382b14;
  --c-ink: #f5cd79;
  --ok: #52be7a;
  --ok-ink: #8be0a9;
  --ok-soft: #173222;
  --bad: #ea6c63;
  --bad-ink: #ffaca5;
  --bad-soft: #3b1c1a;
  --code-bg: #141311;
  --code-ink: #ebe5d9;
  --code-line: #292622;
  --code-hl: #4a2a24;
  --shadow: 0 1px 0 rgba(0, 0, 0, 0.35), 0 10px 28px -16px rgba(0, 0, 0, 0.65);

  --primary: var(--b);
  --primary-fg: #141311;
  --warn: var(--c-ink);
  --info: var(--b-ink);
  --chart-before: rgba(159, 152, 139, 0.36);
  --chart-after: var(--ok);
  --chart-single: var(--b);
}
:root[data-presenter="on"] {
  --line: #cbc4b6;
  --line-2: #ada596;
}
:root[data-theme="dark"][data-presenter="on"] {
  --line: #49433b;
  --line-2: #625b51;
}

@keyframes gh-shake {
  0%, 100% { transform: translateX(0); }
  20% { transform: translateX(-6px); }
  45% { transform: translateX(5px); }
  70% { transform: translateX(-3px); }
}
@keyframes bar-grow {
  from { transform: scaleX(0); }
  to { transform: scaleX(1); }
}
@keyframes pop-in {
  from {
    opacity: 0;
    transform: scale(0.88);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}

*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  height: 100%;
  background: var(--bg);
  color: var(--ink);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.45;
  -webkit-text-size-adjust: 100%;
  overflow: hidden;
}
:root[data-presenter="on"] body { font-size: 16.5px; }
.tabular { font-variant-numeric: tabular-nums; }

.app {
  height: 100vh;
  height: 100dvh;
  max-width: 1400px;
  margin: 0 auto;
  padding: 8px 14px 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  overflow: hidden;
}
#studio-tabs-root {
  flex: 1 1 0;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.topbar {
  flex: none;
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 6px 8px;
  padding: 4px 4px 8px;
  background: transparent;
  border-bottom: 1px solid var(--line-2);
  min-width: 0;
}
.brand {
  font-weight: 800;
  font-size: 15.5px;
  letter-spacing: -0.02em;
  white-space: nowrap;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  color: var(--ink);
}
.brand-btn {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  padding: 2px 6px;
  margin: -2px 0 -2px -4px;
  border-radius: var(--radius-sm);
  font-family: inherit;
  cursor: default;
  transition: background-color 140ms var(--ease), border-color 140ms var(--ease);
}
.brand-btn[data-home-nav="on"] { cursor: pointer; }
.brand-btn[data-home-nav="on"]:hover {
  background: var(--surface-2);
  border-color: var(--line-2);
}
.brand-mark {
  display: block;
  width: 24px;
  height: 24px;
  border-radius: 6px;
  object-fit: cover;
  border: 1px solid var(--line-2);
  flex: none;
}
.brand span {
  color: var(--muted);
  font-weight: 600;
  font-size: 13px;
}
:root[data-presenter="on"] .brand { font-size: 18px; }
.source-info {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 0 1 auto;
  max-width: 320px;
  overflow: hidden;
}
.source-info .compact-select {
  max-width: 170px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.source-name {
  font-weight: 600;
  font-size: 13px;
  max-width: 155px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--ink);
}
:root[data-presenter="on"] .source-name { font-size: 14.5px; max-width: 135px; }
.tab-nav {
  flex: none;
  display: inline-flex;
  align-items: center;
  background: var(--surface-2);
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  padding: 2px;
  gap: 2px;
  max-width: 100%;
  overflow-x: auto;
}
.tab-btn {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--ink-2);
  border-radius: 6px;
  padding: 4px 10px;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
  font-family: inherit;
  transition: background-color 160ms var(--ease), color 160ms var(--ease), border-color 160ms var(--ease);
}
.tab-btn:hover { color: var(--ink); background: var(--surface-3); }
.tab-btn[aria-selected="true"] {
  background: var(--face);
  color: var(--ink);
  border-color: var(--line-2);
}
:root[data-presenter="on"] .tab-btn { font-size: 14.5px; padding: 5px 12px; }
.tab-count {
  font-family: var(--font-mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--surface-3);
  color: var(--muted);
}
.tab-count.has-pending {
  background: var(--c-soft);
  color: var(--c-ink);
}
.topbar-right {
  margin-left: auto;
  flex: none;
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.topbar .btn {
  padding: 3px 8px;
  font-size: 12px;
}
.topbar-menu { position: relative; flex: none; }
.topbar-menu > summary { list-style: none; cursor: pointer; }
.topbar-menu > summary::-webkit-details-marker { display: none; }
.topbar-menu[open] > summary { border-color: var(--b); color: var(--b-ink); }
.topbar-menu-items {
  position: absolute;
  z-index: 30;
  top: calc(100% + 6px);
  right: 0;
  min-width: 126px;
  padding: 5px;
  display: grid;
  gap: 3px;
  background: var(--face);
  border: 1px solid var(--line-2);
  border-radius: var(--radius-sm);
  box-shadow: var(--shadow);
}
.topbar-menu-items .btn { width: 100%; text-align: left; }
.progress-summary {
  max-width: 124px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--ok-ink);
}
.mono-tag {
  font-family: var(--font-mono);
  font-size: 12px;
  padding: 2px 7px;
  border-radius: 6px;
  background: var(--surface-2);
  border: 1px solid var(--line-2);
  color: var(--ink);
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}
.sse-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--muted);
  margin-right: 5px;
}
.sse-dot.live { background: var(--ok); }
.pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
:root[data-presenter="on"] .pill { font-size: 13.5px; padding: 3px 10px; }
.pill.ok { background: var(--ok-soft); color: var(--ok-ink); }
.pill.warn { background: var(--c-soft); color: var(--c-ink); }
.pill.bad { background: var(--bad-soft); color: var(--bad-ink); }
.pill.neutral { background: var(--surface-2); color: var(--muted); border: 1px solid var(--line); }
.pill.accent { background: var(--b-soft); color: var(--b-ink); }
.pill.coral { background: var(--a-soft); color: var(--a-ink); }

.btn {
  appearance: none;
  border: 1px solid var(--line-2);
  background: var(--face);
  color: var(--ink);
  border-radius: var(--radius-sm);
  padding: 6px 12px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  white-space: nowrap;
  font-family: inherit;
  transition: background-color 160ms var(--ease), border-color 160ms var(--ease), color 160ms var(--ease), transform 120ms var(--ease);
}
:root[data-presenter="on"] .btn { font-size: 15px; padding: 7px 14px; }
.btn:hover:not(:disabled) { background: var(--surface-2); border-color: var(--b); }
.btn:active:not(:disabled) { transform: translateY(1px); }
.btn:disabled {
  opacity: 1;
  cursor: not-allowed;
  color: var(--muted);
  background: var(--surface-2);
  border-color: var(--line);
  border-style: dashed;
}
.btn.active { border-color: var(--b); color: var(--b-ink); background: var(--b-soft); }
.btn.primary {
  background: var(--b);
  color: var(--primary-fg);
  border-color: var(--edge);
}
.btn.primary:hover:not(:disabled) { filter: brightness(1.06); background: var(--b); }
.btn.coral {
  background: var(--a);
  color: #fffdf9;
  border: 1.5px solid var(--edge);
  box-shadow: 0 2px 0 var(--edge);
}
:root[data-theme="dark"] .btn.coral { color: #171614; }
.btn.coral:hover:not(:disabled) {
  background: var(--a-2);
  border-color: var(--edge);
}
.btn.warn { background: var(--c-soft); color: var(--c-ink); border-color: var(--c); }
.btn.warn:hover:not(:disabled) { border-color: var(--c-ink); }
.btn.bad { background: var(--bad-soft); color: var(--bad-ink); border-color: var(--bad); }
.btn.bad:hover:not(:disabled) { border-color: var(--bad-ink); }
.btn.ok-soft { background: var(--ok-soft); color: var(--ok-ink); border-color: var(--ok); }
.btn.ok-soft:hover:not(:disabled) { border-color: var(--ok-ink); }
.btn.sm { padding: 4px 9px; font-size: 12px; }
.help-icon-btn {
  appearance: none;
  width: 22px;
  height: 22px;
  border-radius: 999px;
  border: 1px solid var(--line-2);
  background: var(--surface-2);
  color: var(--muted);
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  font-family: var(--font-mono);
}
.help-icon-btn:hover { color: var(--b-ink); border-color: var(--b); background: var(--b-soft); }
.kbd {
  font-family: var(--font-mono);
  font-size: 11px;
  padding: 0 4px;
  border-radius: 3px;
  border: 1px solid currentColor;
  opacity: 0.78;
}

.banner {
  flex: none;
  display: none;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 8px 12px;
  border-radius: var(--radius);
  border: 1px solid var(--bad);
  background: var(--bad-soft);
  color: var(--bad-ink);
  font-weight: 600;
}
.banner.show { display: flex; }

.scan-privacy-notice {
  flex: none;
  padding: 8px 12px;
  border: 1px solid var(--c);
  border-radius: var(--radius);
  background: var(--c-soft);
  color: var(--c-ink);
  font-size: 13px;
  overflow-wrap: anywhere;
}
.scan-privacy-notice summary { cursor: pointer; font-weight: 600; }
.scan-privacy-notice p { margin: 6px 0 0; }

.global-progress {
  flex: none;
  display: grid;
  gap: 6px;
  padding: 6px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--line-2);
  background: var(--face);
  box-shadow: var(--shadow);
  min-width: 0;
}
.global-progress.hidden { display: none; }
.global-progress.is-error {
  border-color: var(--bad);
  background: var(--bad-soft);
}
.global-progress.is-done {
  border-color: var(--ok);
}
.gp-main-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  min-width: 0;
}
.gp-info {
  display: flex;
  align-items: center;
  gap: 7px;
  flex: 1 1 240px;
  min-width: 0;
}
.gp-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--b);
}
.gp-dot.running {
  background: var(--a);
  animation: gp-pulse 1.1s ease-in-out infinite;
}
.gp-dot.done { background: var(--ok); }
.gp-dot.error { background: var(--bad); }
@keyframes gp-pulse {
  0%, 100% { transform: scale(0.85); opacity: 0.55; }
  50% { transform: scale(1.18); opacity: 1; }
}
.gp-detail {
  font-size: 12.5px;
  color: var(--ink-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.gp-track-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 1 260px;
  min-width: 160px;
}
.gp-track {
  flex: 1 1 0;
  height: 7px;
  border-radius: 999px;
  background: var(--surface-3);
  overflow: hidden;
}
.gp-fill {
  height: 100%;
  width: 0%;
  border-radius: 999px;
  background: var(--b);
  transition: width 220ms var(--ease);
}
.global-progress.is-done .gp-fill { background: var(--ok); }
.global-progress.is-error .gp-fill { background: var(--bad); }
.gp-pct,
.gp-elapsed {
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.gp-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.gp-logs {
  border-top: 1px solid var(--line);
  padding-top: 6px;
  max-height: 120px;
  overflow-y: auto;
  display: grid;
  gap: 2px;
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--ink-2);
}
.gp-logs.hidden { display: none; }
.gp-log-line {
  display: flex;
  gap: 8px;
  line-height: 1.4;
  min-width: 0;
  overflow-wrap: anywhere;
}
.gp-log-time { color: var(--muted); flex: none; }
.gp-scan-panel { display: grid; gap: 6px; min-width: 0; }
.gp-heading, .gp-log-heading, .gp-cancel { display: none; }
.global-progress.is-task-fullscreen {
  position: fixed;
  inset: 0;
  z-index: 10000;
  display: grid;
  place-items: center;
  padding: 20px;
  border: 0;
  border-radius: 0;
  background: rgba(12, 24, 32, .64);
  backdrop-filter: blur(5px);
  box-shadow: none;
}
.is-task-fullscreen .gp-scan-panel {
  width: min(720px, 100%);
  max-height: min(680px, calc(100dvh - 40px));
  display: grid;
  grid-template-rows: auto auto auto minmax(90px, 1fr);
  gap: 18px;
  padding: clamp(20px, 3vw, 30px);
  overflow: hidden;
  border: 1px solid var(--line-2);
  border-radius: 18px;
  background: var(--surface);
  box-shadow: 0 24px 90px rgba(0, 0, 0, .28);
}
.is-task-fullscreen .gp-heading { display: flex; align-items: center; gap: 15px; }
.gp-spinner {
  flex: none; width: 45px; height: 45px; border-radius: 50%;
  border: 3px solid var(--surface-3); border-top-color: var(--a);
  animation: gp-spin 1s linear infinite;
}
@keyframes gp-spin { to { transform: rotate(360deg); } }
.gp-heading strong { display: block; font-size: 19px; color: var(--ink); }
.gp-heading p { margin: 4px 0 0; font-size: 12.5px; color: var(--muted); }
.is-task-fullscreen .gp-main-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 12px; }
.is-task-fullscreen .gp-info { grid-column: 1 / -1; }
.is-task-fullscreen .gp-detail { white-space: normal; overflow: visible; }
.is-task-fullscreen .gp-track-wrap { min-width: 0; }
.is-task-fullscreen .gp-track { height: 9px; }
.is-task-fullscreen .gp-actions { justify-content: flex-end; }
.is-task-fullscreen .gp-cancel { display: inline-flex; }
.is-task-fullscreen #gp-toggle-logs-btn, .is-task-fullscreen #gp-close-btn { display: none; }
.is-task-fullscreen .gp-log-heading { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; color: var(--ink); font-size: 13px; font-weight: 650; }
.is-task-fullscreen .gp-log-heading span { font-size: 11px; font-weight: 400; color: var(--muted); }
.is-task-fullscreen .gp-logs {
  display: flex; flex-direction: column; gap: 0; min-height: 170px; max-height: none;
  overflow-y: auto; padding: 6px 12px; border: 1px solid var(--line); border-radius: 10px;
  background: var(--surface-2); font-size: 12px;
}
.is-task-fullscreen .gp-log-line { padding: 7px 0; border-bottom: 1px solid var(--line); animation: gp-log-in 220ms ease-out both; }
.is-task-fullscreen .gp-log-line:last-child { border-bottom: 0; }
@keyframes gp-log-in { from { opacity: 0; transform: translateY(-5px); } to { opacity: 1; transform: translateY(0); } }
@media (prefers-reduced-motion: reduce) {
  .gp-spinner, .gp-dot.running, .is-task-fullscreen .gp-log-line { animation: none; }
  .gp-fill { transition: none; }
}
@media (max-width: 520px) {
  .is-task-fullscreen .gp-main-row { grid-template-columns: 1fr; }
  .is-task-fullscreen .gp-actions { justify-content: flex-start; }
  .is-task-fullscreen .gp-logs { min-height: 120px; }
}

.panel {
  background: var(--surface);
  border: 1px solid var(--line-2);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  min-width: 0;
}
.card-pad {
  padding: 14px 16px;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
  align-content: start;
}
.card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--line);
}
.card-title-group {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.card-title {
  font-size: 15px;
  font-weight: 700;
  margin: 0;
  letter-spacing: -0.01em;
  color: var(--ink);
}
:root[data-presenter="on"] .card-title { font-size: 18px; }
.card-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
}

.tab-panel {
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  overflow: hidden;
}

.badge-eyebrow {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  background: var(--b-soft);
  border: 1px solid var(--line-2);
  border-radius: 999px;
  font-size: 12px;
  font-weight: 700;
  color: var(--b-ink);
  font-family: var(--font-mono);
}

/* Step 1: Overview, Privacy Audit & Secondary Sub-Views */
.workflow-strip {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 3px 2px;
  background: transparent;
}
.workflow-strip-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}
.subpane-stage {
  flex: 1 1 0;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.subpane {
  flex: 1 1 0;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  overflow: hidden;
}
.subpane-scroll {
  overflow-y: auto;
  padding-right: 2px;
}
.panel-fill {
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.panel-fill > .card-head,
.panel-fill > .preview-meta-row,
.panel-fill > .probe-presets,
.panel-fill > .probe-form {
  flex: none;
}
#column-quality-matrix,
#table-preview-body {
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  overflow: hidden;
}
#table-level-banner {
  flex: none;
}
#column-quality-matrix > .table-wrap,
#table-preview-body > .table-wrap {
  flex: 1 1 0;
  min-height: 0;
  overflow: auto;
}
#probe-result {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  display: grid;
  align-content: start;
  gap: 8px;
}
.delivery-verdict {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 8px 12px;
  border: 1px solid var(--line-2);
  border-radius: var(--radius-sm);
  background: var(--surface);
}
.delivery-verdict-main {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 14px;
  min-width: 0;
}
.delivery-verdict-pills {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.delivery-verdict .eq,
:root[data-presenter="on"] .delivery-verdict .eq { font-size: 15px; }
.delivery-workbench {
  flex: 1 1 0;
  min-height: 0;
  min-width: 0;
  display: grid;
  grid-template-columns: minmax(0, 1.55fr) minmax(240px, 0.85fr);
  gap: 12px;
}
.delivery-workbench > .panel-fill,
.delivery-side {
  min-width: 0;
  min-height: 0;
}
.delivery-side {
  overflow-y: auto;
  display: grid;
  align-content: start;
  gap: 10px;
  padding-right: 2px;
}
.delivery-side .jump-card { width: 100%; }
.delivery-side .probe-presets { display: grid; }
.delivery-side .probe-presets .btn { width: 100%; justify-content: flex-start; }
.delivery-side .probe-presets .btn[data-probe-kind="pii"],
.delivery-side .probe-presets .btn[data-probe-kind="raw_or_mix"],
.delivery-side .probe-presets .btn[data-probe-kind="dml"],
.delivery-side .probe-presets .btn[data-probe-kind="deny"] {
  border-color: var(--bad);
  color: var(--bad-ink);
}
.delivery-preview-stage {
  flex: 1 1 0;
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.delivery-preview-stage > .table-wrap {
  flex: 1 1 0;
  min-height: 160px;
}
.delivery-block {
  display: grid;
  gap: 8px;
  align-content: start;
  padding: 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--c);
  background: var(--c-soft);
}
.delivery-block.bad {
  border-color: var(--bad);
  background: var(--bad-soft);
}
.delivery-block p {
  margin: 0;
  color: var(--ink);
  font-size: 13px;
  line-height: 1.5;
}
#delivery-pane-sql #probe-result:empty { display: none; }
#delivery-pane-sql.has-query .delivery-preview-stage { display: none; }
#delivery-pane-sql.is-sparse .delivery-workbench { flex: none; align-items: start; }
#delivery-pane-sql.is-sparse #fuse-arena-card { flex: none; }
.jump-card {
  flex: 1 1 180px;
  border: 1px solid var(--line-2);
  background: var(--surface);
  border-radius: var(--radius-sm);
  padding: 5px 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  text-align: left;
  cursor: pointer;
  font-family: inherit;
  color: var(--ink);
  transition: border-color 160ms var(--ease), background-color 160ms var(--ease);
}
.jump-card:hover {
  border-color: var(--b);
  background: var(--b-soft);
}
.jump-card-text {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}
.jump-card-title {
  flex: none;
  font-size: 12.5px;
  font-weight: 700;
  color: var(--ink);
}
.jump-card-meta {
  font-size: 11.5px;
  color: var(--muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.jump-card-arrow {
  flex: none;
  font-size: 14px;
  font-weight: 700;
  color: var(--b-ink);
}
.tool-fold {
  flex: none;
  background: var(--surface);
  border: 1px solid var(--line-2);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  overflow: hidden;
  min-width: 0;
}
.tool-fold-summary {
  padding: 13px 16px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  cursor: pointer;
  list-style: none;
  font-weight: 700;
  font-size: 14px;
  color: var(--ink);
  user-select: none;
}
.tool-fold-summary::-webkit-details-marker { display: none; }
.tool-fold-summary::after {
  content: "展开";
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
  margin-left: 8px;
}
.tool-fold[open] > .tool-fold-summary::after { content: "收起"; }
.tool-fold-title {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-right: auto;
}
.tool-fold-body {
  padding: 14px 16px 16px;
  border-top: 1px solid var(--line);
  display: grid;
  gap: 12px;
  min-width: 0;
}
.tool-fold-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.overview-hero-grid {
  flex: none;
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
  gap: 10px;
  align-items: stretch;
  overflow: hidden;
}
.overview-hero-grid > .panel {
  overflow: hidden;
  min-height: 0;
  padding: 9px 12px;
  gap: 8px;
}
.health-body {
  display: grid;
  grid-template-columns: minmax(150px, 180px) minmax(0, 1fr);
  gap: 12px;
  align-items: center;
}
:root[data-presenter="on"] .health-body {
  grid-template-columns: minmax(200px, 230px) minmax(0, 1fr);
  gap: 16px;
}
.health-gauge-box {
  display: grid;
  justify-items: center;
  gap: 4px;
  min-width: 0;
  overflow: hidden;
}
.health-gauge-svg {
  width: 118px;
  height: 86px;
  display: block;
}
.health-after-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 4px;
  max-width: 100%;
  font-size: 11.5px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.health-dims {
  min-width: 0;
  display: grid;
  gap: 5px;
  font-size: 12.5px;
}
.dim-row {
  display: grid;
  grid-template-columns: 88px minmax(40px, 1fr) 36px;
  gap: 8px;
  align-items: center;
}
.dim-label {
  white-space: nowrap;
  color: var(--ink);
  font-weight: 500;
}
.dim-track {
  height: 7px;
  border-radius: 4px;
  background: var(--surface-3);
  overflow: hidden;
}
.dim-track i {
  display: block;
  height: 100%;
  background: var(--b);
  border-radius: 4px;
  transform-origin: left center;
  animation: bar-grow 480ms var(--ease);
}
.dim-val {
  text-align: right;
  color: var(--ink);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.compliance-note {
  font-size: 12px;
  color: var(--muted);
  padding-top: 8px;
  border-top: 1px solid var(--line);
  margin: 0;
}
.eq {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 5px;
  font-size: 18px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
:root[data-presenter="on"] .eq { font-size: 28px; }
.eq .op { color: var(--muted); font-weight: 400; font-size: 16px; }
.eq .ok { color: var(--ok-ink); }
.eq .warn { color: var(--c-ink); }
.eq .info { color: var(--b-ink); }
.bar {
  display: flex;
  height: 9px;
  border-radius: 4px;
  overflow: hidden;
  background: var(--surface-3);
}
.bar > div {
  transform-origin: left center;
  animation: bar-grow 500ms var(--ease);
}
.seg-clean { background: var(--ok); }
.seg-quar { background: var(--c); }
.seg-dedup { background: var(--b); }
.legend {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 14px;
  font-size: 12px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
:root[data-presenter="on"] .legend { font-size: 14px; }
.hairline-block {
  padding-top: 7px;
  border-top: 1px solid var(--line);
  display: grid;
  gap: 5px;
}
.sub-label {
  font-size: 12px;
  font-weight: 700;
  color: var(--muted);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.sub-label > :first-child { min-width: 0; }
.sub-label > :last-child:not(:first-child) { white-space: nowrap; flex: none; }
.chip-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.sensitive-fold > summary {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  cursor: pointer;
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
}
.sensitive-fold .chip-list { padding-top: 8px; }
.sensitive-column { font-size: 12px; color: var(--ink-2); }
.sensitive-column:not(:last-child)::after { content: "、"; }
.file-tools > summary { display: inline-block; list-style: none; cursor: pointer; }
.file-tools > summary::-webkit-details-marker { display: none; }
.file-tools-actions { display: inline-flex; flex-wrap: wrap; gap: 5px; margin-left: 5px; }

#overview-pane-summary { overflow-y: auto; padding: 2px 2px 12px; }
#overview-pane-summary > * { flex: none; }
#overview-pane-preview { min-width: 0; scroll-margin-top: 8px; }
#overview-pane-preview .panel-fill { min-height: 220px; max-height: 420px; }
#overview-pane-preview .card-head { flex-wrap: wrap; }
#overview-pane-preview .segmented { flex-wrap: wrap; }
#overview-pane-matrix #column-quality-matrix { max-height: 420px; }
#overview-pane-matrix #column-quality-matrix > .table-wrap { max-height: 360px; }
.overview-detail-body { display: grid; gap: 10px; min-width: 0; }

.matrix-row-clickable { cursor: pointer; }
.matrix-row-clickable:hover td { background: var(--surface-2); }
.matrix-detail-tr td {
  background: var(--surface-2);
  padding: 12px 14px;
  white-space: normal;
}
.matrix-detail-box {
  display: grid;
  gap: 10px;
  min-width: 0;
}
.matrix-detail-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 10px;
}
.matrix-expand-btn {
  padding: 2px 7px;
  font-size: 11px;
}
.table-level-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  background: var(--c-soft);
  border: 1px solid var(--c);
  color: var(--c-ink);
  font-size: 12.5px;
  font-weight: 600;
}

.preview-meta-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--muted);
}
th.preview-col-excluded, td.preview-col-excluded {
  background: var(--bad-soft);
  color: var(--bad-ink);
}
.raw-source-toolbar {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
}
.raw-source-toolbar-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.raw-rows-search-input {
  width: 210px;
  max-width: 100%;
}
.raw-rows-jump-input {
  width: 82px;
}

/* Outbound Attribution Bars & NER Sandbox */
.outbound-summary-grid {
  display: grid;
  gap: 7px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--face);
  border: 1px solid var(--line);
}
.outbound-bar-row {
  display: grid;
  grid-template-columns: 112px minmax(0, 1fr) 54px;
  gap: 8px;
  align-items: center;
  font-size: 12px;
}
.outbound-bar-track {
  height: 7px;
  border-radius: 4px;
  background: var(--surface-3);
  overflow: hidden;
}
.outbound-bar-track i {
  display: block;
  height: 100%;
  border-radius: 4px;
  background: var(--b);
}
.ner-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ner-result {
  display: grid;
  gap: 10px;
}
.ner-meta-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

/* Tab 2: Review & Rules */
.review-toolbar {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 8px;
  padding: 2px;
  background: transparent;
}
.segmented {
  display: inline-flex;
  align-items: center;
  background: var(--surface-2);
  border: 1px solid var(--line-2);
  border-radius: var(--radius-sm);
  padding: 2px;
  gap: 2px;
}
.seg-btn {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted);
  border-radius: 5px;
  padding: 4px 10px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  font-family: inherit;
  font-variant-numeric: tabular-nums;
  transition: background-color 140ms var(--ease), color 140ms var(--ease);
}
.seg-btn:hover { color: var(--ink); }
.seg-btn[aria-selected="true"] {
  background: var(--face);
  color: var(--b-ink);
  border-color: var(--b);
}
.kbd-hints {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--muted);
}
.workspace {
  flex: 1 1 0;
  min-height: 0;
  display: grid;
  grid-template-columns: clamp(220px, 23vw, 270px) minmax(0, 1fr);
  gap: 10px;
  align-items: stretch;
  overflow: hidden;
}
.queue-panel {
  height: 100%;
  min-height: 0;
  overflow-y: auto;
  align-content: start;
  padding: 10px;
  display: grid;
  gap: 5px;
}
.queue-group {
  font-size: 12px;
  color: var(--muted);
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 4px 3px;
}
.queue-group.urgent { color: var(--c-ink); }
.queue-group:first-child { padding-top: 0; }
.queue-item {
  width: 100%;
  text-align: left;
  border: 1px solid transparent;
  background: transparent;
  color: var(--ink);
  border-radius: var(--radius-sm);
  padding: 8px 10px;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 8px;
  font-family: inherit;
  font-size: 13px;
  transition: background-color 140ms var(--ease), border-color 140ms var(--ease);
}
:root[data-presenter="on"] .queue-item { font-size: 15px; padding: 10px 11px; }
.queue-item:hover { background: var(--surface-2); }
.queue-item.active {
  background: var(--b-soft);
  border-color: var(--edge);
}
.q-bar { width: 3px; align-self: stretch; border-radius: 2px; flex: none; background: var(--muted); }
.q-bar.warn { background: var(--c); }
.q-bar.ok { background: var(--ok); }
.q-bar.bad { background: var(--bad); }
.q-text { flex: 1; min-width: 0; overflow-wrap: anywhere; font-weight: 500; }
.q-meta { font-size: 12px; color: var(--muted); white-space: nowrap; font-variant-numeric: tabular-nums; }

.detail-panel {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 0;
  overflow: hidden;
}
.detail-top {
  flex: none;
  padding: 8px 14px 6px;
  border-bottom: 1px solid var(--line);
  display: grid;
  gap: 5px;
  background: var(--surface);
}
.detail-head-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
}
.detail-head-badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex: none;
}
.detail-nav-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.detail-body {
  flex: 1 1 0;
  min-height: 0;
  overflow: hidden;
  padding: 8px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.detail-subpane {
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  overflow: hidden;
}
#detail-pane-plan,
#detail-pane-diff,
#detail-pane-evidence {
  overflow-y: auto;
  padding-right: 2px;
}
.verdict-strip {
  flex: none;
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  padding: 8px 11px;
  display: grid;
  gap: 5px;
}
.verdict-main-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 10px;
  min-width: 0;
}
.verdict-summary-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 260px;
}
.verdict-summary-text {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink);
  line-height: 1.4;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.verdict-summary-text.is-multiline {
  white-space: normal;
  overflow: visible;
}
.verdict-impact-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 14px;
  font-size: 12px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.privacy-review-card {
  border: 1px solid color-mix(in srgb, var(--c) 34%, var(--line));
  background: var(--surface);
}
.privacy-review-intro {
  display: flex;
  align-items: flex-start;
  gap: 9px;
}
.privacy-review-intro-copy {
  display: grid;
  gap: 3px;
  min-width: 0;
}
.privacy-review-lead {
  font-size: 13px;
  font-weight: 700;
  color: var(--ink);
  line-height: 1.45;
}
.privacy-review-copy {
  font-size: 12px;
  color: var(--muted);
  line-height: 1.5;
}
.privacy-review-stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(118px, 1fr));
  gap: 6px;
}
.privacy-review-stat {
  border: 1px solid var(--line);
  border-radius: var(--radius-xs);
  background: var(--surface-2);
  padding: 7px 9px;
}
.privacy-review-stat strong {
  display: block;
  color: var(--ink);
  font-size: 16px;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
}
.privacy-review-stat span {
  display: block;
  margin-top: 2px;
  color: var(--muted);
  font-size: 11px;
}
.privacy-review-steps {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
  gap: 6px;
}
.privacy-review-step {
  border-left: 2px solid var(--line-2);
  padding: 2px 0 2px 9px;
}
.privacy-review-step strong {
  display: block;
  margin-bottom: 2px;
  color: var(--ink);
  font-size: 12px;
}
.privacy-review-step span {
  color: var(--muted);
  font-size: 12px;
  line-height: 1.45;
}
.privacy-review-choice {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.privacy-review-choice span {
  border-radius: var(--radius-xs);
  background: var(--surface-2);
  padding: 5px 8px;
  color: var(--muted);
  font-size: 12px;
}
.privacy-review-example {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  color: var(--muted);
  font-size: 12px;
}
.privacy-review-example code {
  border: 1px solid var(--line);
  border-radius: var(--radius-xs);
  background: var(--surface-2);
  padding: 2px 6px;
  color: var(--ink);
  font-family: var(--font-mono);
  font-size: 11px;
}
.detail-quick-card {
  flex: 0 0 auto;
  min-width: 0;
  min-height: 0;
  max-height: min(38vh, 320px);
  border-top: 1px solid var(--line);
  padding: 8px 0 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  overflow: hidden;
}
.detail-quick-card > .section-title { flex: none; }
.detail-quick-card > .table-wrap {
  flex: 0 1 auto;
  min-height: 0;
  overflow: auto;
}
.detail-quick-card th,
.detail-quick-card td {
  padding: 5px 8px;
  font-size: 12px;
}
.detail-actions-inline {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.detail-normal-card {
  min-height: min(220px, 32vh);
  max-height: min(46vh, 380px);
}
.detail-panel.normal-compare-mode .detail-footer {
  display: none;
}
.detail-panel.normal-compare-mode #detail-pane-plan {
  overflow: hidden;
}
.detail-panel.normal-compare-mode .detail-normal-card {
  flex: 1 1 0;
  min-height: 220px;
  max-height: none;
}
.detail-normal-card th,
.detail-normal-card td {
  padding: 4px 8px;
  font-size: 12px;
}
.row-jump-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 7px;
  font-size: 11px;
  line-height: 1.3;
  font-family: var(--font-mono);
  font-weight: 600;
  border: 1px solid var(--line-2);
  border-radius: var(--radius-xs);
  background: var(--surface);
  color: var(--b-ink);
  cursor: pointer;
}
.row-jump-btn:hover { border-color: var(--b); background: var(--b-soft); }
.cell-clip {
  max-width: 175px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.raw-eye-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.raw-eye-btn svg { flex: none; }
.raw-eye-btn.is-on {
  border-color: var(--c);
  background: var(--c-soft);
  color: var(--c-ink);
}
.detail-quick-card.is-raw-unmasked,
.detail-normal-card.is-raw-unmasked {
  border-color: var(--c);
}
.detail-footer {
  flex: none;
  border-top: 1px solid var(--line-2);
  background: var(--surface);
  padding: 9px 16px;
  display: grid;
  gap: 8px;
  container-type: inline-size;
}
.detail-title { font-size: 16px; font-weight: 700; margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
:root[data-presenter="on"] .detail-title { font-size: 19px; }
.detail-sub { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
.section { display: grid; gap: 8px; min-width: 0; }
.section-title {
  font-size: 13px;
  font-weight: 700;
  color: var(--muted);
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
:root[data-presenter="on"] .section-title { font-size: 15px; }

.qbar-wrap { display: grid; gap: 6px; }
.qbar-track {
  display: flex;
  height: 8px;
  border-radius: 4px;
  overflow: hidden;
  background: var(--surface-3);
}
.qbar-valid { background: var(--ok); }
.qbar-anomaly { background: var(--bad); }
.qbar-missing { background: var(--muted); }
.qbar-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}
.qbar-meta span { display: inline-flex; align-items: center; gap: 5px; }
.dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; flex: none; }
.dot.valid { background: var(--ok); }
.dot.anomaly { background: var(--bad); }
.dot.missing { background: var(--muted); }

.hist-wrap {
  display: grid;
  gap: 8px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  padding: 10px 12px;
}
.hist-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 12px;
  font-size: 12px;
  color: var(--muted);
}
.hist-grid {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 6px 8px;
  align-items: stretch;
}
.hist-yaxis {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  align-items: flex-end;
  font-size: 11px;
  line-height: 1;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  padding: 2px 0;
  user-select: none;
}
:root[data-presenter="on"] .hist-yaxis { font-size: 13px; }
.hist-svg { width: 100%; height: 116px; display: block; }
.hist-xaxis {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  line-height: 1.2;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  user-select: none;
}
:root[data-presenter="on"] .hist-xaxis { font-size: 13px; }
.hist-legend { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 10px; font-size: 12px; }
.swatch {
  display: inline-block;
  width: 10px;
  height: 10px;
  border-radius: 2px;
  margin-right: 4px;
  vertical-align: -1px;
}
.swatch.before { background: var(--chart-before); border: 1px solid var(--muted); }
.swatch.after { background: var(--chart-after); }

.dist {
  display: grid;
  grid-template-columns: minmax(90px, 160px) minmax(0, 1fr) 54px;
  gap: 6px 10px;
  align-items: center;
  font-size: 13px;
}
.dist code { font-family: var(--font-mono); font-size: 12px; overflow-wrap: anywhere; }
.track { height: 7px; border-radius: 4px; background: var(--surface-3); overflow: hidden; }
.track i { display: block; height: 100%; background: var(--b); }
.track.warn i { background: var(--c); }
.dist-n { text-align: right; color: var(--muted); font-variant-numeric: tabular-nums; font-size: 12px; }

.diff-box {
  background: var(--surface-2);
  border-radius: var(--radius-sm);
  padding: 10px 12px;
  font-family: var(--font-mono);
  font-size: 12px;
  display: grid;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
  overflow-x: hidden;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.diff-del { color: var(--bad-ink); }
.diff-ins { color: var(--ok-ink); }
.table-wrap {
  width: 100%;
  max-width: 100%;
  overflow-x: auto;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--face);
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
table.mono-table { font-family: var(--font-mono); }
th, td {
  text-align: left;
  padding: 7px 10px;
  border-bottom: 1px solid var(--line);
  vertical-align: middle;
  white-space: nowrap;
}
th { background: var(--surface-2); color: var(--muted); font-weight: 600; }
.table-wrap thead th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--surface-2);
}
tr:last-child td { border-bottom: none; }
td.wrap-cell { white-space: normal; overflow-wrap: anywhere; min-width: 140px; }
td.cell-conflict-diff, th.cell-conflict-diff {
  background: var(--c-soft);
  color: var(--c-ink);
  font-weight: 700;
  border-bottom-color: var(--c);
}
td.cell-normal-ok, th.cell-normal-ok {
  background: var(--ok-soft);
  color: var(--ok-ink);
  font-weight: 700;
  border-bottom-color: var(--ok);
}
tr.raw-row-highlight td {
  background: var(--c-soft);
  color: var(--ink);
  font-weight: 600;
}

.stage2-details {
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  padding: 8px 12px;
  display: grid;
  gap: 8px;
}
.stage2-summary {
  cursor: pointer;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--b-ink);
  user-select: none;
}
.stage2-body {
  display: grid;
  gap: 10px;
  padding-top: 6px;
  border-top: 1px solid var(--line);
  min-width: 0;
}
.kv-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 8px;
}
.kv-card {
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--face);
  display: grid;
  gap: 3px;
  min-width: 0;
}
.kv-k { font-size: 11px; color: var(--muted); font-weight: 600; }
.kv-v { font-size: 12.5px; color: var(--ink); overflow-wrap: anywhere; }

.runbook-card {
  border-left: 3px solid var(--b);
  padding: 8px 12px;
  background: var(--face);
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
  display: grid;
  gap: 4px;
}
.runbook-ref { font-family: var(--font-mono); font-size: 12px; color: var(--muted); }
.runbook-text { margin: 0; font-size: 13px; white-space: pre-wrap; overflow-wrap: anywhere; }

.plan-card {
  border: 1px solid var(--line-2);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  padding: 10px 12px;
  display: grid;
  gap: 8px;
}
.plan-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr);
  gap: 8px;
}
.plan-block {
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--face);
  display: grid;
  gap: 5px;
  align-content: start;
  min-width: 0;
}
.op-detail-list {
  display: grid;
  gap: 6px;
}
.op-detail-item {
  padding: 7px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--face);
  display: grid;
  gap: 4px;
}
.op-detail-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
}
.op-detail-title {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--ink);
}
.op-detail-effect {
  font-size: 12px;
  color: var(--ink);
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.op-param-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  color: var(--muted);
}
.decision-compare-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}
.decision-option-card {
  padding: 7px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--face);
  display: grid;
  gap: 3px;
  align-content: start;
  min-width: 0;
}
.decision-option-card.is-recommended {
  border-color: var(--c);
  background: var(--c-soft);
}
.decision-option-card.is-disabled {
  opacity: 0.72;
  border-style: dashed;
}
.decision-option-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 12px;
  font-weight: 700;
  color: var(--ink);
}
.decision-option-body {
  font-size: 11.5px;
  color: var(--ink);
  line-height: 1.35;
  overflow-wrap: anywhere;
}
.decision-option-meta {
  font-size: 11px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.impact-hints {
  font-size: 12px;
  color: var(--muted);
  display: flex;
  flex-wrap: wrap;
  gap: 6px 12px;
  padding-top: 6px;
  font-variant-numeric: tabular-nums;
}

.actions-bar {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(148px, 1fr));
  gap: 8px;
  padding-top: 12px;
  border-top: 1px solid var(--line);
}
.detail-footer .actions-bar {
  padding-top: 0;
  border-top: 0;
}
.detail-footer .reject-box {
  max-height: 210px;
  overflow-y: auto;
}
.detail-footer .rule-preview {
  max-height: none;
  overflow: hidden;
}
.decision-btn {
  padding: 8px 10px;
  background: var(--face);
  color: var(--ink);
  border: 1px solid var(--line-2);
  font-weight: 600;
  min-width: 0;
  min-height: 40px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  white-space: nowrap;
}
.decision-btn:hover:not(:disabled) { background: var(--surface-2); border-color: var(--b); }
.decision-btn.tone-ok { border-color: var(--ok); color: var(--ok-ink); }
.decision-btn.tone-warn { border-color: var(--c); color: var(--c-ink); }
.decision-btn.tone-bad { border-color: var(--bad); color: var(--bad-ink); }
.decision-btn:disabled,
.decision-btn.tone-ok:disabled,
.decision-btn.tone-warn:disabled,
.decision-btn.tone-bad:disabled {
  opacity: 1;
  color: var(--muted);
  background: var(--surface-2);
  border-color: var(--line);
  border-style: dashed;
}

.reject-box {
  display: none;
  gap: 8px;
  padding: 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line-2);
  background: var(--surface-2);
}
.reject-box.show { display: grid; }
.chip-row { display: flex; flex-wrap: wrap; gap: 6px; }
.chip-btn {
  appearance: none;
  border: 1px solid var(--line-2);
  background: var(--face);
  color: var(--ink);
  border-radius: 6px;
  padding: 4px 9px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  font-family: inherit;
}
.chip-btn:hover { border-color: var(--edge); color: var(--b-ink); }
.reject-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: stretch; }
.input {
  flex: 1 1 200px;
  min-width: 0;
  width: 100%;
  border: 1px solid var(--line-2);
  background: var(--face);
  color: var(--ink);
  border-radius: var(--radius-sm);
  padding: 8px 10px;
  font-family: inherit;
  font-size: 13px;
  resize: vertical;
}
.input:focus { outline: 2px solid var(--b); outline-offset: -1px; }
.input.mono { font-family: var(--font-mono); font-size: 12px; }

.rule-preview {
  display: none;
  border: 1px solid var(--line-2);
  border-radius: var(--radius-sm);
  padding: 12px;
  gap: 9px;
  background: var(--surface-2);
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
}
.rule-preview.show { display: grid; }
.rule-preview > * { min-width: 0; }
.rule-preview-title > span:first-child {
  min-width: 0;
  overflow-wrap: anywhere;
}
.rule-preview-title > .pill { flex: none; }
.bt-bars {
  display: grid;
  gap: 7px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--face);
  border: 1px solid var(--line);
}
.bt-bar-row {
  display: grid;
  grid-template-columns: minmax(92px, 118px) minmax(0, 1fr) minmax(68px, 82px);
  gap: 10px;
  align-items: center;
  font-size: 12px;
}
.bt-track { height: 9px; border-radius: 4px; background: var(--surface-3); overflow: hidden; }
.bt-track i { display: block; height: 100%; border-radius: 4px; }
.bt-track.ok i { background: var(--ok); }
.bt-track.bad i { background: var(--bad); }
.bt-val { text-align: right; font-weight: 700; font-variant-numeric: tabular-nums; }
.bt-val.ok { color: var(--ok-ink); }
.bt-val.bad { color: var(--bad-ink); }
.rule-metrics {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}
.rm-card {
  background: var(--face);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  padding: 8px 10px;
}
.rm-k { font-size: 11px; color: var(--muted); }
.rm-v { font-size: 16px; font-weight: 700; font-variant-numeric: tabular-nums; }
.rm-v.bad { color: var(--bad-ink); }
.rm-v.ok { color: var(--ok-ink); }
.rm-v.warn { color: var(--c-ink); }
.rule-preview-details {
  min-width: 0;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--face);
  overflow: hidden;
}
.rule-preview-details > summary {
  min-height: 34px;
  padding: 7px 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: var(--ink-2);
  font-size: 12px;
  font-weight: 650;
  cursor: pointer;
  list-style-position: inside;
}
.rule-preview-details > summary::after {
  content: "展开";
  color: var(--muted);
  font-size: 11px;
  font-weight: 600;
}
.rule-preview-details[open] > summary::after { content: "收起"; }
.rule-preview-detail-body {
  min-width: 0;
  max-height: min(25vh, 250px);
  padding: 0 10px 10px;
  display: grid;
  gap: 9px;
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
}
.rule-actions {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 8px;
}
.rule-actions .btn {
  min-width: 0;
  justify-content: center;
  text-align: center;
}
.code-pre {
  margin: 0;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--code-bg);
  color: var(--code-ink);
  border: 1px solid var(--code-line);
  font-family: var(--font-mono);
  font-size: 12px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 260px;
  min-width: 0;
  max-width: 100%;
  overflow-x: hidden;
  overflow-y: auto;
}
.rules-list { display: grid; gap: 8px; }
.rule-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  min-width: 0;
}
.rule-row-info {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  min-width: 0;
  font-size: 13px;
}
.rule-row-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

/* Cross-Period Offline Recheck */
.cross-period-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.cross-period-hero {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 10px;
}
.cp-metric {
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--surface-2);
  display: grid;
  gap: 3px;
}
.cp-metric.highlight {
  background: var(--ok-soft);
  border-color: var(--ok);
}
.cp-metric-k { font-size: 11.5px; color: var(--muted); font-weight: 600; }
.cp-metric-v { font-size: 17px; font-weight: 700; color: var(--ink); font-variant-numeric: tabular-nums; }
.cp-metric.highlight .cp-metric-v { color: var(--ok-ink); }

/* Step 3: SQL Query Console, Verification & Delivery */
.drawer {
  display: none;
  gap: 10px;
  padding: 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line-2);
  background: var(--surface-2);
}
.drawer.show { display: grid; }
.outbound-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.chain-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.chain-node {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--line-2);
  background: var(--surface-2);
  font-family: var(--font-mono);
  font-size: 12px;
}
.chain-node.ok { border-color: var(--ok); }
.chain-node.bad { border-color: var(--bad); background: var(--bad-soft); }
.chain-arrow { color: var(--muted); font-size: 12px; flex: none; }

.probe-presets { display: flex; flex-wrap: wrap; gap: 8px; }
.probe-form { display: flex; flex-wrap: wrap; gap: 8px; }
.probe-input {
  flex: 1 1 240px;
  min-width: 0;
  border: 1px solid var(--line-2);
  background: var(--face);
  color: var(--ink);
  border-radius: var(--radius-sm);
  padding: 7px 10px;
  font-family: var(--font-mono);
  font-size: 12px;
}
.probe-input:focus { outline: 2px solid var(--b); outline-offset: -1px; }
.probe-result { display: grid; gap: 8px; }
.ast-pipeline {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.ast-gate-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 600;
  border: 1px solid var(--line-2);
  background: var(--surface-2);
  color: var(--muted);
}
.ast-gate-chip.pass { background: var(--ok-soft); border-color: var(--ok); color: var(--ok-ink); }
.ast-gate-chip.blocked { background: var(--bad-soft); border-color: var(--bad); color: var(--bad-ink); }
.bare-contrast-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 9px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--c);
  background: var(--c-soft);
  color: var(--c-ink);
  font-size: 12.5px;
  font-weight: 600;
}
.shield-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  font-size: 13px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.shield-banner.ok { background: var(--ok-soft); color: var(--ok-ink); border: 1px solid var(--ok); }
.shield-banner.bad { background: var(--bad-soft); color: var(--bad-ink); border: 1px solid var(--bad); }
.shield-banner.anim-shake { animation: gh-shake 0.42s var(--ease); }
.receipt-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  font-size: 12px;
  font-family: var(--font-mono);
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.drill-steps { display: grid; gap: 8px; }
.drill-step {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: start;
  gap: 8px 12px;
  padding: 9px 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  font-size: 13px;
}
.drill-step > .pill {
  justify-self: end;
  flex: none;
}
.drill-step.ok { border-left: 3px solid var(--ok); }
.drill-step.warn { border-left: 3px solid var(--c); }
.drill-step.bad { border-left: 3px solid var(--bad); }
.drill-step-left {
  display: grid;
  gap: 2px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.drill-step-left strong {
  color: var(--ink);
  font-weight: 700;
}

.dual-track-grid {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
  align-items: start;
  padding-right: 2px;
}
.track-card {
  padding: 14px;
  border-radius: var(--radius-md);
  border: 1px solid var(--line-2);
  background: var(--face);
  display: grid;
  gap: 12px;
  align-content: start;
  min-width: 0;
}
.track-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.track-title {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  color: var(--ink);
}
.checklist-grid {
  display: grid;
  gap: 6px;
}
.checklist-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  border: 1px solid var(--line);
  font-size: 12.5px;
}
.track-boundary-note {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
  padding-top: 6px;
  border-top: 1px solid var(--line);
}
.mcp-format-picker {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.mcp-format-picker label {
  color: var(--muted);
  font-size: 12px;
  font-weight: 700;
}
.mcp-format-picker .compact-select {
  min-width: 210px;
}
.mcp-format-hint {
  min-height: 38px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  color: var(--muted);
  font-size: 12px;
  line-height: 1.45;
}
.export-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.artifact-list { display: grid; gap: 6px; }
.artifact-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  font-size: 12px;
}

/* Launcher */
.launcher-shell {
  flex: 1 1 0;
  min-height: 0;
  width: 100%;
  margin: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.launcher-bar {
  flex: none;
  padding: 12px 2px 2px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
}
.launcher-bar-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.launcher-bar-title {
  margin: 0;
  font-size: 21px;
  font-weight: 700;
  color: var(--ink);
}
:root[data-presenter="on"] .launcher-bar-title { font-size: 18px; }
.launcher-bar-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.launcher-deck {
  flex: 1 1 0;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1.25fr) minmax(300px, 0.85fr);
  gap: 16px;
  align-items: stretch;
  min-width: 0;
}
.launcher-col {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.launcher-col .card-head {
  min-height: 34px;
  flex: none;
}
.launcher-card {
  width: min(100%, 1200px);
  flex: 1 1 0;
  min-height: 0;
  align-self: center;
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
  padding-bottom: 4px;
}
.launcher-workspace {
  background: var(--surface);
  border: 1px solid var(--line-2);
  border-radius: var(--radius);
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
}
.launcher-source-tabs {
  display: flex;
  align-items: center;
  gap: 20px;
  border-bottom: 1px solid var(--line);
}
.launcher-source-tab {
  appearance: none;
  border: 0;
  border-bottom: 2px solid transparent;
  border-radius: 0;
  margin-bottom: -1px;
  padding: 2px 0 10px;
  color: var(--muted);
  background: transparent;
  font: 600 14px var(--font-sans);
  cursor: pointer;
}
.launcher-source-tab[aria-selected="true"] { color: var(--b-ink); border-color: var(--b); }
.launcher-source-tab:focus-visible { outline: 2px solid var(--b); outline-offset: 3px; }
.launcher-controls {
  display: flex;
  align-items: end;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 14px;
  padding-top: 4px;
  margin-top: auto;
}
.launcher-secondary {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 18px;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--surface);
  border: 1px solid var(--line-2);
  border-radius: var(--radius);
}
.launcher-history-section { min-height: 0; display: flex; flex-direction: column; gap: 10px; }
.launcher-secondary > .launcher-history-section { flex: 1 1 0; }
.launcher-history-section + .launcher-history-section { border-top: 1px solid var(--line); padding-top: 14px; }
.launcher-history-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.launcher-secondary .recent-list { flex: 1 1 0; min-height: 0; max-height: none; overflow-y: auto; }
.launcher-recent-source-section {
  flex: none;
  padding-top: 12px;
  border-top: 1px solid var(--line);
}
.launcher-recent-source-section .recent-list {
  flex: none;
  max-height: clamp(132px, 22vh, 184px);
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}
.launcher-recent-source-section .launcher-source-item {
  min-width: 0;
  padding: 7px 9px;
  gap: 6px;
  border: 0;
  border-radius: var(--radius-sm);
  background: var(--surface-2);
}
.launcher-recent-source-section .launcher-source-item-main {
  display: flex;
  align-items: center;
  gap: 6px;
}
.launcher-recent-source-section .recent-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.launcher-recent-source-section .launcher-source-item-main .muted { display: none; }
.launcher-recent-source-section .launcher-source-add { font-size: 11.5px; }
.launcher-secondary .recent-list > .empty { padding: 8px 0; }
.launcher-staged-section {
  flex: none;
  display: grid;
  gap: 6px;
  min-width: 0;
}
.launcher-staged-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
  max-height: 116px;
  overflow-y: auto;
  align-content: start;
  padding-right: 2px;
}
.launcher-staged-row {
  min-width: 0;
  min-height: 34px;
  padding: 5px 8px;
  gap: 6px;
  background: var(--surface-2);
}
.launcher-staged-row .upload-ref-meta {
  gap: 5px;
  flex: 1 1 auto;
}
.launcher-staged-row .upload-ref-name {
  flex: 1 1 auto;
}
.launcher-staged-row .pill,
.launcher-staged-row .mono-tag,
.launcher-staged-row .upload-ref-size {
  flex: none;
}
.launcher-staged-row .upload-ref-size { font-size: 10.5px; }
.launcher-staged-row .compact-select {
  max-width: 82px;
  padding: 1px 5px;
  font-size: 10.5px;
}
.launcher-staged-row .detail-actions-inline {
  flex: none;
  gap: 4px;
}
.launcher-staged-empty {
  min-height: 38px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 8px;
  border: 1px dashed var(--line-2);
  border-radius: var(--radius-sm);
  color: var(--muted);
  font-size: 12px;
}
.launcher-staged-empty strong { color: var(--ink-2); font-size: 12.5px; }
.launcher-examples .demo-preset-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding-top: 8px;
}
.launcher-examples .demo-preset-btn {
  width: auto;
  padding: 6px 10px;
}
.launcher-examples { color: var(--muted); font-size: 12px; }
.launcher-examples summary { cursor: pointer; }
.launcher-examples .demo-preset-desc { display: none; }
.launcher-secondary .recent-item { background: transparent; border: 0; border-bottom: 1px solid var(--line); border-radius: 0; padding: 10px 2px; }
.launcher-secondary .recent-item:hover:not(:disabled) { background: var(--surface-2); }
.launcher-source-item {
  width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 12px;
  border: 0; border-bottom: 1px solid var(--line); background: transparent; color: var(--ink);
  padding: 10px 2px; text-align: left; font: inherit; cursor: pointer;
}
.launcher-source-item:hover:not(:disabled) { background: var(--surface-2); }
.launcher-source-item:disabled { cursor: default; }
.launcher-source-item-main, .launcher-run-main { min-width: 0; display: grid; gap: 3px; font-size: 13px; }
.launcher-source-item-main .muted, .launcher-run-files { font-size: 12px; color: var(--muted); }
.launcher-run-files { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
.launcher-source-add { color: var(--b-ink); font-size: 12px; font-weight: 600; white-space: nowrap; }
.launcher-source-item:disabled .launcher-source-add { color: var(--muted); }
.launcher-selection-empty {
  display: grid; gap: 8px; padding: 10px 0; border-top: 1px solid var(--line);
  color: var(--ink); font-size: 13px;
}
.launcher-selection-empty p { margin: 0; color: var(--muted); line-height: 1.6; }
.launcher-run-title-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-width: 0; }
.launcher-run-action { flex: none; color: var(--b-ink); font-size: 12px; font-weight: 700; white-space: nowrap; }
.dropzone {
  border: 1.5px dashed var(--line-2);
  border-radius: var(--radius-md);
  background: var(--face);
  padding: 14px 12px;
  display: grid;
  justify-items: center;
  gap: 8px;
  text-align: center;
  cursor: pointer;
  transition: border-color 160ms var(--ease), background-color 160ms var(--ease);
}
.launcher-col .dropzone {
  flex: none;
  min-height: 110px;
  align-content: center;
}
.launcher-col .dropzone.has-files {
  flex: none;
  min-height: 54px;
  padding: 8px 12px;
  gap: 4px;
}
.dropzone:hover, .dropzone.dragover {
  border-color: var(--b);
  background: var(--b-soft);
}
.dropzone-title { font-size: 14px; font-weight: 700; color: var(--ink); }
.dropzone-sub { font-size: 11.5px; color: var(--muted); line-height: 1.35; }
.format-chips { display: flex; flex-wrap: wrap; justify-content: center; gap: 5px; }
.upload-table-list {
  max-height: 200px;
  overflow-y: auto;
  display: grid;
  gap: 6px;
  align-content: start;
  padding-right: 2px;
}
.upload-list-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--muted);
  font-weight: 600;
  padding: 0 2px;
}
.upload-ref-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--face);
  font-size: 12px;
  min-width: 0;
}
.upload-ref-row .compact-select {
  padding: 2px 6px;
  font-size: 11.5px;
  max-width: 120px;
}
.upload-ref-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
}
.upload-ref-name {
  font-weight: 600;
  color: var(--ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.selected-source {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 8px;
  padding: 7px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--b);
  background: var(--b-soft);
  min-width: 0;
}
.selected-source-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 13px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.path-row { flex: none; display: flex; flex-wrap: nowrap; gap: 8px; align-items: center; min-width: 0; }
.path-input {
  flex: 1 1 0;
  min-width: 0;
  border: 1px solid var(--line-2);
  background: var(--face);
  color: var(--ink);
  border-radius: var(--radius-sm);
  padding: 7px 10px;
  font-family: var(--font-mono);
  font-size: 12px;
}
.path-row .btn { flex: none; }
.path-input:focus { outline: 2px solid var(--b); outline-offset: -1px; }
.ref-chip-row {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
  max-height: 64px;
  overflow-y: auto;
}
.ref-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  padding: 3px 8px;
  border-radius: 999px;
  border: 1px solid var(--line-2);
  background: var(--face);
  font-size: 11.5px;
  color: var(--ink-2);
  min-width: 0;
}
.ref-chip-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.ref-chip-rm {
  border: 0;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
  padding: 0 2px;
  font-size: 13px;
  line-height: 1;
}
.ref-chip-rm:hover { color: var(--ink); }
.launcher-options {
  flex: none;
  display: grid;
  grid-template-columns: repeat(2, minmax(140px, 190px));
  gap: 12px;
  align-items: end;
}
.opt-field { display: grid; gap: 4px; min-width: 0; }
.opt-label { font-size: 12px; font-weight: 600; color: var(--muted); }
.launcher-cta-row {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.launcher-cta-row .btn.primary { min-width: 190px; }
.launcher-err {
  flex: none;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  color: var(--bad-ink);
  background: var(--bad-soft);
  border: 1px solid var(--bad);
  border-radius: var(--radius-sm);
  padding: 10px 12px;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.launcher-err-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.demo-preset-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 7px;
}
.launcher-col .demo-preset-grid {
  flex: 1 1 0;
  min-height: 0;
  max-height: none;
  overflow-y: auto;
  align-content: start;
  padding-right: 2px;
}
.demo-preset-btn {
  width: 100%;
  text-align: left;
  border: 1px solid var(--line-2);
  background: var(--face);
  color: var(--ink);
  border-radius: var(--radius-sm);
  padding: 9px 11px;
  cursor: pointer;
  display: grid;
  gap: 3px;
  font-family: inherit;
  transition: border-color 160ms var(--ease), background-color 160ms var(--ease);
}
.demo-preset-btn:hover:not(:disabled) {
  border-color: var(--b);
  background: var(--b-soft);
}
.demo-preset-btn:disabled { cursor: not-allowed; opacity: 0.65; }
.demo-preset-title { font-size: 13px; font-weight: 700; overflow-wrap: anywhere; }
.demo-preset-desc { font-size: 12px; color: var(--muted); overflow-wrap: anywhere; }

.recent-wrap {
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
}
.recent-wrap > .section-title {
  flex: none;
}
.recent-list {
  flex: 1 1 0;
  min-height: 0;
  max-height: none;
  display: grid;
  gap: 6px;
  overflow-y: auto;
  align-content: start;
  padding-right: 2px;
}
.launcher-col .recent-list > .empty {
  padding: 4px 0;
}
.recent-item {
  width: 100%;
  text-align: left;
  border: 1px solid var(--line);
  background: var(--face);
  color: var(--ink);
  border-radius: var(--radius-sm);
  padding: 9px 11px;
  cursor: pointer;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 10px;
  font-family: inherit;
  font-size: 13px;
  min-width: 0;
}
.recent-item:hover:not(:disabled) {
  border-color: var(--b);
  background: var(--surface-2);
}
.launcher-history-row {
  display: flex;
  align-items: stretch;
  gap: 6px;
  min-width: 0;
}
.launcher-history-row > .recent-item,
.launcher-history-row > .launcher-source-item {
  flex: 1 1 auto;
  min-width: 0;
}
.history-delete-btn {
  flex: none;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--muted);
  border-radius: var(--radius-sm);
  padding: 6px 8px;
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.history-delete-btn:hover:not(:disabled) {
  color: #b42318;
  border-color: rgba(180, 35, 24, 0.35);
  background: rgba(180, 35, 24, 0.06);
}
.history-delete-btn:disabled {
  cursor: default;
  opacity: 0.55;
}
.recent-name { font-weight: 600; overflow-wrap: anywhere; min-width: 0; }
.recent-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); }

/* Modals, Help & Toast */
.modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(17, 24, 39, 0.56);
  display: none;
  align-items: center;
  justify-content: center;
  padding: 12px;
  z-index: 40;
}
.modal-backdrop.show,
.modal-backdrop.modal-backdrop-hidden { display: flex; }
.modal-dialog {
  width: 100%;
  max-width: 740px;
  max-height: calc(100vh - 24px);
  overflow-y: auto;
  background: var(--surface);
  border: 1px solid var(--line-2);
  border-radius: var(--radius);
  padding: 18px;
  display: grid;
  gap: 14px;
  box-shadow: 0 20px 50px rgba(17, 24, 39, 0.28);
}
.modal-dialog.compact { max-width: 560px; }
.modal-dialog.modal-wide { max-width: 860px; }
.modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--line);
}
.modal-foot {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 10px;
  border-top: 1px solid var(--line);
}
.modal-copy { margin: 0; font-size: 13px; color: var(--ink); }
.help-sections { display: grid; gap: 10px; }
.help-item {
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--face);
  display: grid;
  gap: 4px;
}
.help-item strong { font-size: 13px; color: var(--ink); }
.help-item p { margin: 0; font-size: 12.5px; color: var(--ink-2); }
.settings-grid { display: grid; gap: 10px; }
.settings-grid.hidden { display: none; }
.settings-tabs {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
  padding: 4px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--face);
  margin-bottom: 10px;
}
.settings-tab-btn {
  appearance: none;
  border: 0;
  border-radius: calc(var(--radius-sm) - 2px);
  background: transparent;
  color: var(--ink-2);
  font-size: 12.5px;
  font-weight: 600;
  padding: 6px 10px;
  cursor: pointer;
}
.settings-tab-btn[aria-selected="true"] {
  background: var(--surface);
  color: var(--ink);
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
}
.settings-mono-preview {
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.45;
  resize: none;
}
.settings-check {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 7px 9px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--face);
  font-size: 12px;
  color: var(--ink-2);
  cursor: pointer;
}
.settings-check input {
  margin-top: 2px;
  flex: none;
}
.gw-advanced-details {
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--face);
  padding: 6px 10px;
}
.gw-advanced-details summary {
  cursor: pointer;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-2);
  user-select: none;
}
.gw-advanced-body {
  display: grid;
  gap: 8px;
  padding-top: 8px;
}
.settings-row-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
@media (max-width: 560px) { .settings-row-2 { grid-template-columns: minmax(0, 1fr); } }
.settings-status-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.settings-discovered-models {
  display: grid;
  gap: 6px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  min-width: 0;
}
.settings-discovered-models.hidden { display: none; }
.settings-discovered-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--muted);
}
.settings-model-chips {
  max-height: 92px;
  overflow-y: auto;
}
.settings-model-chip {
  padding: 3px 8px;
  border-radius: 999px;
  border: 1px solid var(--line-2);
  background: var(--face);
  color: var(--ink-2);
  font-family: var(--font-mono);
  font-size: 11.5px;
  cursor: pointer;
}
.settings-model-chip.active {
  border-color: var(--b);
  background: var(--b-soft);
  color: var(--b);
  font-weight: 600;
}
.settings-feedback {
  border: 1px solid var(--line-2);
  background: var(--face);
  color: var(--ink-2);
  border-radius: var(--radius-sm);
  padding: 8px 10px;
  font-size: 12px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.settings-feedback.ok { border-color: var(--ok); background: var(--ok-soft); color: var(--ok-ink); }
.settings-feedback.bad { border-color: var(--bad); background: var(--bad-soft); color: var(--bad-ink); }
.reject-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.inline-setting {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--muted);
  font-weight: 600;
}
.toast {
  position: fixed;
  right: 16px;
  bottom: 76px;
  max-width: min(440px, calc(100vw - 32px));
  padding: 10px 14px;
  border-radius: var(--radius-md);
  border: 1px solid var(--line-2);
  background: var(--face);
  color: var(--ink);
  font-size: 13px;
  font-weight: 600;
  line-height: 1.45;
  overflow-wrap: anywhere;
  box-shadow: var(--shadow);
  display: none;
  z-index: 50;
  pointer-events: none;
}
.toast.show { display: block; }
.toast.bad { border-color: var(--bad); color: var(--bad-ink); background: var(--bad-soft); }
.toast.ok { border-color: var(--ok); color: var(--ok-ink); background: var(--ok-soft); }
.muted { color: var(--muted); }
.empty { color: var(--muted); font-size: 13px; padding: 10px 4px; }
.hidden { display: none !important; }
.compact-select {
  border: 1px solid var(--line-2);
  background: var(--face);
  color: var(--ink);
  border-radius: var(--radius-sm);
  padding: 5px 8px;
  font-size: 12px;
  font-weight: 600;
  font-family: inherit;
  max-width: 100%;
  min-width: 0;
  cursor: pointer;
}
.compact-select:focus { outline: 2px solid var(--b); outline-offset: -1px; }
:root[data-presenter="on"] .compact-select { font-size: 14px; padding: 6px 10px; }

@container (max-width: 780px) {
  .actions-bar { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .decision-btn-reject { grid-column: 1 / -1; }
  .rule-metrics { grid-template-columns: minmax(0, 1fr); }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    transition: none !important;
    animation: none !important;
  }
}
@media (max-width: 1200px) {
  .kbd-hints { display: none; }
}
@media (max-width: 1080px) {
  .topbar { flex-wrap: wrap; }
}
@media (max-width: 900px) {
  html, body { height: 100%; overflow: hidden; }
  .app { height: 100dvh; min-height: 0; overflow: hidden; }
  #studio-tabs-root { height: auto; min-height: 0; overflow: hidden; }
  .tab-panel { height: auto; min-height: 0; overflow-y: auto; }
  .subpane-stage, .subpane, .panel-fill, .launcher-shell, .launcher-card {
    height: auto;
    overflow: visible;
  }
  .subpane-stage, .subpane, .panel-fill, .workspace, .detail-body, .detail-subpane { flex: none; }
  .launcher-deck,
  .overview-hero-grid,
  .dual-track-grid,
  .delivery-workbench,
  .workspace {
    grid-template-columns: minmax(0, 1fr);
    overflow: visible;
  }
  .launcher-col,
  .queue-panel,
  .detail-panel {
    height: auto;
    overflow: visible;
  }
  .detail-body, .detail-subpane { overflow: visible; }
  .actions-bar { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .decision-btn-reject { grid-column: 1 / -1; }
  .rule-metrics { grid-template-columns: minmax(0, 1fr); }
  .topbar-right { flex: 0 1 auto; max-width: 100%; flex-wrap: wrap; }
  html:has(#launcher-shell:not(.hidden)),
  body:has(#launcher-shell:not(.hidden)) { height: 100%; overflow: hidden; }
  body:has(#launcher-shell:not(.hidden)) .app { height: 100dvh; min-height: 0; overflow: hidden; }
  #launcher-shell:not(.hidden) { height: auto; min-height: 0; overflow: hidden; }
  #launcher-shell:not(.hidden) .launcher-card { height: 100%; min-height: 0; overflow: hidden; }
  #launcher-shell:not(.hidden) .launcher-deck {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr) minmax(190px, 0.42fr);
    overflow: hidden;
  }
  #launcher-shell:not(.hidden) .launcher-secondary {
    display: flex;
    flex-direction: column;
    gap: 0;
  }
}
@media (max-width: 560px) {
  .topbar-right > .pill { display: none; }
  .launcher-workspace, .launcher-secondary { padding: 14px; }
  .launcher-workspace { gap: 8px; }
  .launcher-recent-source-section { padding-top: 8px; }
  .launcher-recent-source-section .recent-list {
    max-height: 88px;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .launcher-staged-list {
    grid-template-columns: minmax(0, 1fr);
    max-height: 102px;
  }
  .launcher-options { grid-template-columns: repeat(2, minmax(0, 1fr)); width: 100%; }
  .launcher-cta-row, .launcher-cta-row .btn.primary { width: 100%; }
  .launcher-col .dropzone { min-height: 76px; }
  .launcher-source-item { align-items: flex-start; }
  .launcher-selection-empty { gap: 8px; padding: 12px 0; }
  .launcher-selection-empty p { display: none; }
}`;

const STUDIO_APP_SCRIPT = `(() => {
  const SVG_NS = "ht" + "tp:" + "//www.w3.org/2000/svg";
  const DEFAULT_COMPLIANCE_NOTICE = "本指标为本地确定性数据健康度指数（data_health_index），非持牌机构官方测评结论，不构成合规过审承诺。";
  const SAMPLE_NER_TEXT = "联系人王建国，手机13912345678，身份证110105199001011232，住址杭州市西湖区文三路90号，邮箱wangjg@example.org。";
  const DIM_LABEL_MAP = {
    metadata_alignment: "元数据对齐",
    schema_completeness: "模式完整性",
    format_consistency: "格式一致性",
    topology_integrity: "拓扑与约束"
  };
  const STATUS_LABELS = {
    DETECTED: "已检出",
    TRIALED: "已试算",
    AUTO_APPROVED: "自动通过",
    AWAITING_HUMAN: "待裁决",
    APPROVED: "已批准",
    QUARANTINED: "已隔离",
    REJECTED: "已驳回",
    RULE_DRAFTED: "规则草案",
    ARCHIVED: "已归档",
    COMPILED: "已编译",
    STALE: "已过期"
  };
  const REJECT_PRESETS = [
    "「无」为合法业务值，保留原值",
    "「0」为真实业务值，不是缺失，保留原值",
    "同标段合法多期签署，勿自动合并",
    "跨量纲指标，禁止直接求和"
  ];
  const FALLBACK_SQL_PROBES = [
    { id: "safe", category: "safe", kind: "allow", label: "抽样查看前 5 行", sql: "SELECT * FROM clean_verified_view LIMIT 5" },
    { id: "pii", category: "pii", kind: "deny", label: "验证敏感列屏蔽", sql: "SELECT 联系电话 FROM clean_verified_view LIMIT 5" },
    { id: "raw_or_mix", category: "raw_or_mix", kind: "deny", label: "验证原表隔离", sql: "SELECT * FROM raw_immutable_snapshot LIMIT 5" },
    { id: "dml", category: "dml", kind: "deny", label: "验证只读拦截", sql: "DELETE FROM raw_immutable_snapshot WHERE 1=1" }
  ];

  function readSessionToken() {
    const cfg = document.getElementById("dataclinic-studio-config");
    if (!cfg) return "";
    try {
      const parsed = JSON.parse(cfg.textContent || "{}");
      return typeof parsed.sessionToken === "string" ? parsed.sessionToken : "";
    } catch {
      return "";
    }
  }

  const SESSION_TOKEN = readSessionToken();
  const TAMPER_STEP_LABELS = {
    clean_copy_verify: "原件副本验真",
    inject_data_tamper: "副本篡改注入",
    verify_data_tamper: "SHA-256 瞬间拦截"
  };
  let state = null;
  let activeTab = "overview";
  let deliveryPane = "sql";
  let detailPane = "plan";
  let homeViewOpen = false;
  let caseFilter = "all";
  let selectedCaseId = null;
  let activeDraft = null;
  let toastTimer = null;
  let outboundOpen = false;
  let rulesDrawerOpen = false;
  let recheckModalOpen = false;
  let recheckModalTrigger = null;
  let helpModalOpen = false;
  let helpModalTrigger = null;
  let settingsModalOpen = false;
  let settingsModalTrigger = null;
  let settingsActiveTab = "llm";
  let settingsLlmDirty = false;
  let settingsGwDirty = false;
  let settingsClearKeyPending = false;
  let settingsResetEndpointPending = false;
  let settingsBusy = false;
  let settingsDiscoveredModels = [];
  let settingsDiscoveredEndpoint = "";
  let gwClearBillingSecretPending = false;
  let gwClearMeteringSecretPending = false;
  let gwBusy = false;
  let tablePreviewMode = "raw";
  let showNormalContrast = false;
  const rawSourceView = {
    loading: false,
    loadedKey: "",
    error: "",
    q: "",
    offset: 0,
    limit: 50,
    highlightRowId: null,
    data: null
  };
  const expandedMatrixCols = new Set();
  let lastVerify = null;
  let compileConfirmOpen = false;
  let compileConfirmTrigger = null;
  let compileInFlight = false;
  let compileBlockedByPending = false;
  let sessionGen = 0;
  let stateReqSeq = 0;
  let activeSessionKey = "";
  let demoPresetsCache = { loadedForKey: null, inFlightGen: -1, datasets: [], sqlProbes: [] };
  let lastDeliveryArtifacts = [];
  let lastPurificationManifest = null;
  let mcpPreviewCache = { loadedForGen: -1, snippet: null, formats: [], selectedFormatId: "cherry-studio" };
  const evidenceCache = new Map();
  const rawEvidenceCache = new Map();
  let revealRawEvidence = false;
  let rawEvidenceLoading = false;
  let gpClockTimer = null;
  let gpPollInFlight = false;
  let gpTickCount = 0;
  let gpLogsOpen = false;
  let gpFrozenElements = [];
  let gpWasFullscreen = false;
  let gpPreviousFocus = null;
  let gpRenderedLogKeys = [];
  let gpRenderedTaskId = null;
  const taskProgressView = {
    visible: false,
    active: false,
    taskId: null,
    kind: null,
    expectedKind: null,
    cancelRequested: false,
    cancelInFlight: false,
    awaitingServerTask: false,
    status: "idle",
    stepIndex: 0,
    stepTotal: 0,
    percent: 0,
    stageLabel: "",
    detailLabel: "",
    startedAtMs: 0,
    elapsedMs: 0,
    logs: [],
    diagnostic: null
  };

  const launcherState = {
    sourceTab: "upload",
    sourceMode: null,
    runId: null,
    localPath: "",
    localPaths: [],
    refPathDraft: "",
    referencePaths: [],
    referenceFiles: [],
    uploadedTables: [],
    historyTables: [],
    filename: null,
    format: null,
    sizeBytes: null,
    sheets: [],
    selectedSheet: "",
    scanChoice: "redacted",
    scanChoiceTouched: false,
    distillMode: "offline",
    lastAction: null,
    busy: false,
    busyText: "",
    error: "",
    errorSource: null,
    recentSources: [],
    recentRuns: [],
    runsLoaded: false
  };
  const launcherDrafts = { upload: null, path: null };
  const LAUNCHER_DRAFT_KEYS = [
    "sourceMode", "runId", "localPath", "localPaths", "uploadedTables", "referenceFiles", "referencePaths",
    "refPathDraft", "filename", "format", "sizeBytes", "sheets", "selectedSheet"
  ];

  function selectConflictSampleColumns(sampleRow, focusColumns, maxCols) {
    const limit = typeof maxCols === "number" && maxCols > 0 ? maxCols : 6;
    const allKeys = sampleRow && typeof sampleRow === "object" ? Object.keys(sampleRow) : [];
    const focusCols = new Set(Array.isArray(focusColumns) ? focusColumns.filter(Boolean) : []);
    const cols = [];
    const pushCol = (name) => {
      if (name && allKeys.includes(name) && !cols.includes(name) && cols.length < limit) {
        cols.push(name);
      }
    };
    pushCol("_row_id");
    pushCol(allKeys.find((k) => k !== "_row_id" && !focusCols.has(k)));
    for (const fc of focusCols) pushCol(fc);
    for (const k of allKeys) pushCol(k);
    return cols;
  }

  function isLongHashLikeValue(val) {
    return typeof val === "string" && /^[a-f0-9]{20,}$/i.test(val.trim());
  }

  function selectFocusedCaseColumns(sampleRow, focusColumns, fallbackColumns, maxCols, includeRowId) {
    const limit = typeof maxCols === "number" && maxCols > 0 ? maxCols : 5;
    const allKeys = sampleRow && typeof sampleRow === "object" ? Object.keys(sampleRow) : [];
    const cols = [];
    const pushCol = (name) => {
      if (!name || (!includeRowId && name === "_row_id") || !allKeys.includes(name) || cols.includes(name)) return;
      if (cols.length < limit) cols.push(name);
    };
    if (includeRowId) pushCol("_row_id");
    for (const fc of (Array.isArray(focusColumns) ? focusColumns : [])) pushCol(fc);
    const nonHashCandidates = [
      ...(Array.isArray(fallbackColumns) ? fallbackColumns : []),
      ...allKeys
    ].filter((k) => k !== "_row_id" && !isLongHashLikeValue(sampleRow[k]));
    for (const k of nonHashCandidates) pushCol(k);
    for (const k of (Array.isArray(fallbackColumns) ? fallbackColumns : [])) pushCol(k);
    for (const k of allKeys) pushCol(k);
    return cols;
  }

  function parsePositiveRowId(val) {
    if (typeof val === "number") return Number.isInteger(val) && val >= 1 ? val : null;
    if (typeof val === "string" && /^\\d+$/.test(val.trim())) {
      const n = Number(val.trim());
      return Number.isInteger(n) && n >= 1 ? n : null;
    }
    return null;
  }

  function formatCompactRowTag(rowId, rawRowNum) {
    if (rawRowNum !== null) return "#" + String(rawRowNum);
    if (rowId === null || rowId === undefined || rowId === "") return "—";
    const s = String(rowId);
    if (s.length > 16) return "#" + s.slice(0, 8) + "…" + s.slice(-4);
    return "#" + s;
  }

  function renderRowJumpCell(rowId, rawRowNum) {
    const label = formatCompactRowTag(rowId, rawRowNum);
    const fullTitle = rowId !== undefined && rowId !== null && String(rowId) !== ""
      ? (rawRowNum !== null ? ("第 " + rawRowNum + " 行 · " + String(rowId) + "（点击跳转原表）") : String(rowId))
      : (rawRowNum !== null ? ("跳转原始原表第 " + rawRowNum + " 行") : "");
    if (rawRowNum !== null) {
      return el("td", {}, [
        el("button", {
          type: "button",
          className: "row-jump-btn",
          "data-raw-row-id": String(rawRowNum),
          title: fullTitle,
          textContent: label + " ↗",
          onClick: () => { jumpToRawSourceTab(rawRowNum); }
        })
      ]);
    }
    return el("td", { title: fullTitle || undefined, textContent: label });
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null) continue;
        if (k === "className") node.className = String(v);
        else if (k === "textContent") node.textContent = String(v);
        else if (k === "disabled") node.disabled = Boolean(v);
        else if (k === "multiple") {
          node.multiple = Boolean(v);
          if (v) node.setAttribute("multiple", "");
        }
        else if (k === "value") node.value = String(v);
        else if (k === "onClick") node.addEventListener("click", v);
        else if (k === "onChange") node.addEventListener("change", v);
        else node.setAttribute(k, String(v));
      }
    }
    if (children) {
      for (const child of Array.isArray(children) ? children : [children]) {
        if (child === null || child === undefined) continue;
        node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
      }
    }
    return node;
  }

  function svgEl(tag, attrs, children) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null) continue;
        if (k === "textContent") node.textContent = String(v);
        else node.setAttribute(k, String(v));
      }
    }
    if (children) {
      for (const child of Array.isArray(children) ? children : [children]) {
        if (child === null || child === undefined) continue;
        node.appendChild(child);
      }
    }
    return node;
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function fmtNum(n) {
    return typeof n === "number" && Number.isFinite(n) ? n.toLocaleString("zh-CN") : "0";
  }

  function fmtAxis(n) {
    if (typeof n !== "number" || !Number.isFinite(n)) return "0";
    const abs = Math.abs(n);
    if (abs === 0) return "0";
    if (abs >= 1e9) return (n / 1e9).toFixed(1) + "G";
    if (abs >= 1e6) return (n / 1e6).toFixed(1) + "M";
    if (abs >= 1e4) return (n / 1e3).toFixed(1) + "k";
    if (Number.isInteger(n)) return String(n);
    return Number(n.toFixed(2)).toString();
  }

  function fmtBytes(n) {
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "";
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
    if (n >= 1024) return (n / 1024).toFixed(1) + " KB";
    return n + " B";
  }

  function fmtTimeShort(iso) {
    if (!iso) return "";
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return "";
      const pad = (x) => String(x).padStart(2, "0");
      return (d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
    } catch {
      return "";
    }
  }

  function showToast(msg, kind) {
    const toast = document.getElementById("toast");
    if (!toast) return;
    toast.textContent = msg;
    toast.className = "toast show" + (kind ? " " + kind : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.className = "toast"; }, 3600);
  }

  function showAlertBanner(msg) {
    const banner = document.getElementById("alert-banner");
    const text = document.getElementById("alert-text");
    if (!banner || !text) return;
    text.textContent = msg;
    banner.className = "banner show";
  }

  function hideAlertBanner() {
    const banner = document.getElementById("alert-banner");
    if (banner) banner.className = "banner";
  }

  function setElHidden(id, hide) {
    const node = document.getElementById(id);
    if (!node) return;
    if (hide) node.classList.add("hidden");
    else node.classList.remove("hidden");
  }

  function initTheme() {
    const root = document.documentElement;
    const btn = document.getElementById("theme-toggle");
    let saved = null;
    try { saved = localStorage.getItem("dataclinic-theme"); } catch {}
    const apply = (theme) => {
      root.setAttribute("data-theme", theme);
      if (btn) btn.textContent = theme === "dark" ? "亮色" : "暗色";
    };
    apply(saved === "dark" ? "dark" : "light");
    if (btn) {
      btn.addEventListener("click", () => {
        const next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
        apply(next);
        try { localStorage.setItem("dataclinic-theme", next); } catch {}
      });
    }
  }

  function initPresenter() {
    const root = document.documentElement;
    const btn = document.getElementById("presenter-toggle");
    let saved = null;
    try { saved = localStorage.getItem("dataclinic-presenter"); } catch {}
    const apply = (on) => {
      root.setAttribute("data-presenter", on ? "on" : "off");
      if (btn) {
        btn.className = "btn" + (on ? " active" : "");
        btn.setAttribute("aria-pressed", on ? "true" : "false");
      }
    };
    apply(saved === "on");
    if (btn) {
      btn.addEventListener("click", () => {
        const next = root.getAttribute("data-presenter") !== "on";
        apply(next);
        try { localStorage.setItem("dataclinic-presenter", next ? "on" : "off"); } catch {}
      });
    }
  }

  function openHelpModal(triggerEl) {
    const modal = document.getElementById("help-modal");
    if (!modal) return;
    helpModalTrigger = triggerEl || (typeof document !== "undefined" ? document.activeElement : null);
    helpModalOpen = true;
    modal.className = "modal-backdrop show";
    const closeBtn = document.getElementById("close-help-btn");
    if (closeBtn && typeof closeBtn.focus === "function") closeBtn.focus();
  }

  function closeHelpModal() {
    const modal = document.getElementById("help-modal");
    helpModalOpen = false;
    if (modal) modal.className = "modal-backdrop";
    const trig = helpModalTrigger;
    helpModalTrigger = null;
    if (trig && typeof trig.focus === "function") trig.focus();
  }

  function settingsModeLabel(mode) {
    if (mode === "local-llm") return "本地/内网模型";
    if (mode === "redacted") return "境内脱敏模型";
    return "纯离线";
  }

  function formatLlmErrorChinese(rawMsg) {
    const msg = String(rawMsg || "").trim();
    if (!msg) return "校验或请求失败";
    const localHostMatch = /Disallowed LLM endpoint '([^']+)' for local-llm mode/i.exec(msg);
    if (localHostMatch) {
      return "「本地/内网大模型」模式仅允许本机回环或内网地址（当前域名：" + localHostMatch[1] + "）。请改填本地服务地址，或切换为「境内脱敏模型」。";
    }
    const hostMatch = /Disallowed LLM endpoint '([^']+)'/i.exec(msg);
    if (hostMatch) {
      return "接口域名「" + hostMatch[1] + "」不在默认境内合规白名单内。如需使用中转或自定义 OpenAI 兼容网关，请勾选下方「允许自定义公网 HTTPS 网关」（出域前仍会执行 4 层脱敏与审计留档）。";
    }
    const modelMatch = /Disallowed overseas\\/proxy model '([^']*)'/i.exec(msg);
    if (modelMatch) {
      return "模型标识「" + modelMatch[1] + "」默认受海外前缀策略拦截；若通过自定义 OpenAI 兼容网关调用，请勾选下方「允许自定义公网 HTTPS 网关」。";
    }
    if (/Insecure LLM endpoint/i.test(msg)) {
      return "远程接口必须使用 HTTPS 协议，仅本机回环或内网地址允许明文 HTTP。";
    }
    if (/LLM connectivity test is forbidden in 'offline' mode|forbidden in 'offline' mode/i.test(msg)) {
      return "当前为纯离线模式，已禁止联网探测。请将提炼或扫描模式切换为「境内脱敏模型 / 脱敏单 Agent」或「本地/内网模型」后再试。";
    }
    if (/LLM endpoint is not configured/i.test(msg)) {
      return "尚未配置接口地址，请填写兼容 /v1 接口地址或选择上方服务商预设。";
    }
    const sizeMatch = /Upload exceeds maximum allowed size\\s*\\((\\d+)\\s*bytes\\)/i.exec(msg);
    if (sizeMatch) {
      const maxMb = Math.round(Number(sizeMatch[1]) / (1024 * 1024));
      return "文件超过上传大小上限（" + maxMb + " MB），请改用右侧「打开本机路径」直接只读接入，无需重复拷贝上传。";
    }
    if (/XLSX ZIP decompressed size exceeds limit/i.test(msg)) {
      return "XLSX 工作簿解压体积超过安全保护阈值，建议将其导出为 UTF-8 CSV 后再加入。";
    }
    if (/x-opencode-session/i.test(msg)) {
      return "OpenCode Go 接口拒绝了请求：缺少 x-opencode-session 会话头，或未满足 OpenCode Go 客户端/区域限制。新版已自动补充会话头与客户端标识；若仍报错，请在 OpenCode Console 的 Settings → Privacy → Regions 为 DeepSeek 开启 Global 区域，或确认工作区已开通对应权限。";
    }
    if (/EntitlementError|OpenCode Go subscription required/i.test(msg)) {
      return "OpenCode Go 订阅鉴权未通过，请确认 API Key 对应工作区已开通 Go 订阅，或改用 Pay-as-you-go 接口。";
    }
    const wallMatch = /LLM wall-clock timeout exceeded\\s*\\((\\d+)ms,\\s*model=([^,)]+)(?:,\\s*turns=(\\d+),\\s*llmCalls=(\\d+),\\s*toolCalls=(\\d+))?\\)/i.exec(msg);
    if (wallMatch) {
      const secs = Math.max(1, Math.round(Number(wallMatch[1]) / 1000));
      const mName = wallMatch[2].trim();
      const turnsNum = Number(wallMatch[3] || 0);
      const callsNum = Number(wallMatch[4] || 0);
      const toolsNum = Number(wallMatch[5] || 0);
      if (wallMatch[4] !== undefined && callsNum === 0) {
        return "外部模型首次响应超时（等待 " + secs + " 秒未收到回传，模型：" + mName + "，当前轮次 " + turnsNum + "）。可能是网关排队、跨境网络阻塞或模型推理耗时过长；可稍后重试或点击「切回纯离线重试」。";
      }
      if (wallMatch[4] !== undefined) {
        return "外部模型多轮扫描总耗时达到上限（" + secs + " 秒，模型：" + mName + "，已完成 " + callsNum + " 次推理与 " + toolsNum + " 次查表）。可重试或点击「切回纯离线重试」。";
      }
      return "外部模型扫描总耗时超过上限（" + secs + " 秒，模型：" + mName + "）。可能是网络阻塞或模型思考耗时较长，可重试或点击「切回纯离线重试」。";
    }
    const agentFailMatch = /^\\[([^\\]]+)\\]\\s*LLM failure\\s*\\(([^)]+)\\):\\s*(.+)$/i.exec(msg);
    if (agentFailMatch) {
      const mName = agentFailMatch[2];
      const detail = agentFailMatch[3].trim();
      if (/^40[13]\\b/.test(detail)) {
        return "外部模型鉴权或权限被拒（" + mName + "）：" + detail;
      }
      if (/^404\\b/.test(detail)) {
        return "未找到外部模型或接口路径（" + mName + "）：" + detail;
      }
      if (/^400\\b/.test(detail)) {
        return "外部模型接口拒绝请求（" + mName + "）：" + detail;
      }
      return "外部模型调用失败（" + mName + "）：" + detail;
    }
    return msg;
  }

  function setSettingsFeedback(kind, message) {
    const box = document.getElementById("settings-feedback");
    if (!box) return;
    if (!message) {
      box.textContent = "";
      box.className = "settings-feedback hidden";
      return;
    }
    box.textContent = String(message);
    box.className = "settings-feedback " + (kind === "ok" ? "ok" : kind === "bad" ? "bad" : "");
  }

  function setGatewayFeedback(kind, message) {
    const box = document.getElementById("gw-feedback");
    if (!box) return;
    if (!message) {
      box.textContent = "";
      box.className = "settings-feedback hidden";
      return;
    }
    box.textContent = String(message);
    box.className = "settings-feedback " + (kind === "ok" ? "ok" : kind === "bad" ? "bad" : "");
  }

  function switchSettingsTab(nextTab) {
    settingsActiveTab = nextTab === "gateway" ? "gateway" : "llm";
    const llmTab = document.getElementById("settings-tab-llm");
    const gwTab = document.getElementById("settings-tab-gateway");
    const llmPane = document.getElementById("settings-pane-llm");
    const gwPane = document.getElementById("settings-pane-gateway");
    if (llmTab) llmTab.setAttribute("aria-selected", settingsActiveTab === "llm" ? "true" : "false");
    if (gwTab) gwTab.setAttribute("aria-selected", settingsActiveTab === "gateway" ? "true" : "false");
    if (llmPane) llmPane.className = settingsActiveTab === "llm" ? "settings-grid" : "settings-grid hidden";
    if (gwPane) gwPane.className = settingsActiveTab === "gateway" ? "settings-grid" : "settings-grid hidden";
  }

  function updateGwCliPreviewLive() {
    const previewEl = document.getElementById("gw-cli-preview");
    if (!previewEl) return;
    const readVal = (id, fallback) => {
      const n = document.getElementById(id);
      return n && String(n.value || "").trim() ? String(n.value).trim() : String(fallback);
    };
    const parts = [
      "dataclinic mcp-http",
      "--registry <GATES_REGISTRY.json>",
      "--keys <CALLER_KEYS.json>",
      "--profile " + readVal("gw-profile-select", "commerce"),
      "--max-rows " + readVal("gw-max-rows", 50),
      "--max-offset " + readVal("gw-max-offset", 100),
      "--max-concurrent " + readVal("gw-max-concurrent", 2),
      "--max-rpm " + readVal("gw-max-rpm", 60),
      "--max-daily-calls " + readVal("gw-max-daily-calls", 200),
      "--max-daily-rows " + readVal("gw-max-daily-rows", 500)
    ];
    previewEl.value = parts.join(" ");
  }

  function syncGatewayStatusPills(cfg) {
    const gw = cfg || (state && state.gatewayConfig) || null;
    if (!gw || !gw.billingMode) return;
    const statusRow = document.getElementById("gw-status-row");
    if (statusRow) {
      clearNode(statusRow);
      statusRow.appendChild(el("span", { className: "pill neutral", textContent: gw.profile === "local" ? "当前生效 · 档位：本机完整" : "当前生效 · 档位：对外 2+1" }));
      statusRow.appendChild(el("span", { className: "pill neutral", textContent: "鉴权：" + String(gw.billingMode) }));
      statusRow.appendChild(el("span", {
        className: "pill " + (gw.hasBillingSecret && !gwClearBillingSecretPending ? "ok" : "neutral"),
        textContent: gwClearBillingSecretPending ? "验签密钥：待清除" : gw.hasBillingSecret ? ("验签密钥：" + (gw.billingSecretMasked || "已配置")) : "验签密钥：未配置"
      }));
      statusRow.appendChild(el("span", {
        className: "pill " + (gw.hasMeteringSecret && !gwClearMeteringSecretPending ? "ok" : "neutral"),
        textContent: gwClearMeteringSecretPending ? "推量密钥：待清除" : gw.hasMeteringSecret ? ("推量密钥：" + (gw.meteringSecretMasked || "已配置")) : "推量密钥：未配置"
      }));
    }
  }

  function syncGatewaySettingsForm(cfg) {
    const gw = cfg || (state && state.gatewayConfig) || null;
    if (!gw || !gw.billingMode) return;
    syncGatewayStatusPills(gw);
    const profileSel = document.getElementById("gw-profile-select");
    if (profileSel) profileSel.value = gw.profile || "commerce";
    const modeSel = document.getElementById("gw-billing-mode");
    if (modeSel) modeSel.value = gw.billingMode || "local-key";
    const numMap = [
      ["gw-max-rows", gw.maxRows, 50],
      ["gw-max-offset", gw.maxOffset, 100],
      ["gw-max-concurrent", gw.maxConcurrentPerCaller, 2],
      ["gw-max-rpm", gw.maxRequestsPerMinute, 60],
      ["gw-max-daily-calls", gw.maxDailyCalls, 200],
      ["gw-max-daily-rows", gw.maxDailyRows, 500]
    ];
    for (const pair of numMap) {
      const inp = document.getElementById(pair[0]);
      if (inp) inp.value = String(pair[1] !== undefined && pair[1] !== null ? pair[1] : pair[2]);
    }
    const billEp = document.getElementById("gw-billing-endpoint");
    if (billEp) billEp.value = gw.billingVerifyEndpoint || "";
    const billSec = document.getElementById("gw-billing-secret");
    if (billSec) {
      billSec.value = "";
      billSec.placeholder = gw.hasBillingSecret ? ("已配置 (" + (gw.billingSecretMasked || "****") + ")，留空不变") : "留空表示不修改";
    }
    const metEp = document.getElementById("gw-metering-endpoint");
    if (metEp) metEp.value = gw.meteringPushEndpoint || "";
    const metSec = document.getElementById("gw-metering-secret");
    if (metSec) {
      metSec.value = "";
      metSec.placeholder = gw.hasMeteringSecret ? ("已配置 (" + (gw.meteringSecretMasked || "****") + ")，留空不变") : "留空表示不修改";
    }
    const advWebhooks = document.getElementById("gw-advanced-webhooks");
    if (advWebhooks) {
      advWebhooks.open = Boolean(
        gw.billingMode !== "local-key" ||
        gw.billingVerifyEndpoint ||
        gw.meteringPushEndpoint ||
        gw.hasBillingSecret ||
        gw.hasMeteringSecret
      );
    }
    const cliPreview = document.getElementById("gw-cli-preview");
    if (cliPreview) {
      if (gw.cliCommandPreview) cliPreview.value = gw.cliCommandPreview;
      else updateGwCliPreviewLive();
    }
  }

  function syncLlmStatusPills(cfg) {
    const llm = cfg || (state && state.llmConfig) || null;
    if (!llm) return;
    const statusRow = document.getElementById("settings-status-row");
    if (statusRow) {
      clearNode(statusRow);
      const scanMode = llm.defaultPrivacyMode || llm.privacyMode || llm.mode || "offline";
      if (scanMode === llm.mode) {
        statusRow.appendChild(el("span", { className: "pill neutral", textContent: "当前生效：" + settingsModeLabel(llm.mode) }));
      } else {
        statusRow.appendChild(el("span", { className: "pill neutral", textContent: "当前生效 · 扫描：" + settingsModeLabel(scanMode) }));
        statusRow.appendChild(el("span", { className: "pill neutral", textContent: "提炼：" + settingsModeLabel(llm.mode) }));
      }
      statusRow.appendChild(el("span", {
        className: "pill " + (llm.allowCustomEndpoint ? "warn" : "neutral"),
        textContent: llm.allowCustomEndpoint ? "自定义公网网关：已开启" : (llm.endpointSource === "studio" ? "接口：自定义" : "接口：默认/环境")
      }));
      statusRow.appendChild(el("span", {
        className: "pill " + (llm.hasApiKey && !settingsClearKeyPending ? "ok" : "neutral"),
        id: "settings-key-pill",
        textContent: settingsClearKeyPending
          ? "密钥：待保存清除"
          : llm.hasApiKey
            ? ("密钥：" + (llm.apiKeyMasked || "已配置"))
            : "密钥：未配置"
      }));
      if (llm.complianceValid === false && llm.complianceError) {
        statusRow.appendChild(el("span", { className: "pill bad", textContent: "合规拦截：" + formatLlmErrorChinese(llm.complianceError) }));
      }
    }
  }

  function syncPresetDropdownFromInputs() {
    const presetSel = document.getElementById("settings-preset-select");
    const endpointInput = document.getElementById("settings-endpoint-input");
    const modelInput = document.getElementById("settings-model-input");
    if (!presetSel) return;
    const presets = state && state.llmConfig && Array.isArray(state.llmConfig.presets) ? state.llmConfig.presets : [];
    const ep = endpointInput ? endpointInput.value.trim() : "";
    const mid = modelInput ? modelInput.value.trim() : "";
    const matched = presets.find((p) => p.endpoint === ep && p.modelId === mid);
    presetSel.value = matched ? matched.id : "";
  }

  function syncSettingsForm(cfg) {
    const llm = cfg || (state && state.llmConfig) || null;
    if (!llm) return;
    syncLlmStatusPills(llm);

    const presetSel = document.getElementById("settings-preset-select");
    const presets = Array.isArray(llm.presets) ? llm.presets : [];
    if (presetSel) {
      clearNode(presetSel);
      presetSel.appendChild(el("option", { value: "", textContent: "自定义接入…" }));
      for (const p of presets) {
        presetSel.appendChild(el("option", { value: p.id, textContent: p.label }));
      }
      const matched = presets.find((p) => p.endpoint === llm.endpoint && p.modelId === llm.modelId);
      presetSel.value = matched ? matched.id : "";
    }

    const modeSel = document.getElementById("settings-mode-select");
    if (modeSel) modeSel.value = llm.mode || "offline";
    const scanSel = document.getElementById("settings-scan-mode-select");
    if (scanSel) scanSel.value = llm.defaultPrivacyMode || llm.privacyMode || "offline";
    const allowCustomCb = document.getElementById("settings-allow-custom-endpoint");
    if (allowCustomCb) allowCustomCb.checked = Boolean(llm.allowCustomEndpoint);
    const endpointInput = document.getElementById("settings-endpoint-input");
    if (endpointInput && !settingsResetEndpointPending) endpointInput.value = llm.endpoint || "";
    const modelInput = document.getElementById("settings-model-input");
    if (modelInput) modelInput.value = llm.modelId || "";
    const keyInput = document.getElementById("settings-apikey-input");
    if (keyInput) {
      keyInput.value = "";
      keyInput.type = "password";
      keyInput.placeholder = llm.hasApiKey ? ("已配置 (" + (llm.apiKeyMasked || "****") + ")，留空保持不变") : "输入 API Key（本机 Ollama 可留空）";
    }
    const toggleKeyBtn = document.getElementById("settings-toggle-apikey-btn");
    if (toggleKeyBtn) toggleKeyBtn.textContent = "显示";
  }

  function syncDiscoveredModelsSelection() {
    const modelInput = document.getElementById("settings-model-input");
    const curModel = modelInput ? modelInput.value.trim() : "";
    const sel = document.getElementById("settings-discovered-models-select");
    if (sel) {
      const hasMatch = curModel && settingsDiscoveredModels.includes(curModel);
      sel.value = hasMatch ? curModel : "";
    }
    const chipsBox = document.getElementById("settings-discovered-models-chips");
    if (chipsBox && chipsBox.children) {
      for (const chip of Array.from(chipsBox.children)) {
        const chipModel = chip && typeof chip.getAttribute === "function" ? chip.getAttribute("data-model-id") : "";
        chip.className = "settings-model-chip" + (chipModel && chipModel === curModel ? " active" : "");
      }
    }
  }

  function selectDiscoveredModel(modelId) {
    const cleanId = typeof modelId === "string" ? modelId.trim() : "";
    if (!cleanId) return;
    const modelInput = document.getElementById("settings-model-input");
    if (modelInput) modelInput.value = cleanId;
    settingsLlmDirty = true;
    syncDiscoveredModelsSelection();
    syncPresetDropdownFromInputs();
  }

  function renderDiscoveredModels(models, endpointKey) {
    const unique = [];
    const seen = new Set();
    for (const item of Array.isArray(models) ? models : []) {
      const clean = typeof item === "string" ? item.trim() : "";
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      unique.push(clean);
    }
    settingsDiscoveredModels = unique;
    settingsDiscoveredEndpoint = unique.length > 0 ? String(endpointKey || "").trim() : "";

    const wrap = document.getElementById("settings-discovered-models-wrap");
    const countEl = document.getElementById("settings-discovered-models-count");
    const sel = document.getElementById("settings-discovered-models-select");
    const chipsBox = document.getElementById("settings-discovered-models-chips");
    const datalist = document.getElementById("settings-model-presets");

    if (datalist && datalist.children) {
      const existingStatic = new Set();
      for (const opt of Array.from(datalist.children)) {
        const isDisc = opt && typeof opt.getAttribute === "function" && opt.getAttribute("data-discovered") === "1";
        if (isDisc) {
          datalist.removeChild(opt);
        } else if (opt && typeof opt.value === "string" && opt.value) {
          existingStatic.add(opt.value);
        } else if (opt && typeof opt.getAttribute === "function" && opt.getAttribute("value")) {
          existingStatic.add(opt.getAttribute("value"));
        }
      }
      for (const m of unique) {
        if (existingStatic.has(m)) continue;
        datalist.appendChild(el("option", { value: m, textContent: m, "data-discovered": "1" }));
      }
    }

    if (unique.length === 0) {
      if (wrap) wrap.className = "settings-discovered-models hidden";
      if (countEl) countEl.textContent = "0";
      if (sel) {
        clearNode(sel);
        sel.appendChild(el("option", { value: "", textContent: "选择发现的模型…" }));
        sel.value = "";
      }
      if (chipsBox) clearNode(chipsBox);
      return;
    }

    if (wrap) wrap.className = "settings-discovered-models";
    if (countEl) countEl.textContent = String(unique.length) + " 个";
    if (sel) {
      clearNode(sel);
      sel.appendChild(el("option", { value: "", textContent: "选择发现的模型…" }));
      for (const m of unique) {
        sel.appendChild(el("option", { value: m, textContent: m }));
      }
    }
    if (chipsBox) {
      clearNode(chipsBox);
      for (const m of unique.slice(0, 24)) {
        chipsBox.appendChild(el("button", {
          type: "button",
          className: "settings-model-chip",
          "data-model-id": m,
          textContent: m,
          onClick: () => { selectDiscoveredModel(m); }
        }));
      }
    }
    syncDiscoveredModelsSelection();
  }

  function applySettingsPreset(presetId) {
    const presets = state && state.llmConfig && Array.isArray(state.llmConfig.presets) ? state.llmConfig.presets : [];
    const preset = presets.find((p) => p.id === presetId);
    settingsLlmDirty = true;
    if (!preset) return;
    settingsResetEndpointPending = false;
    const endpointInput = document.getElementById("settings-endpoint-input");
    const modelInput = document.getElementById("settings-model-input");
    const modeSel = document.getElementById("settings-mode-select");
    const scanSel = document.getElementById("settings-scan-mode-select");
    if (endpointInput) endpointInput.value = preset.endpoint || "";
    if (modelInput) modelInput.value = preset.modelId || "";
    if (modeSel && preset.recommendedMode) modeSel.value = preset.recommendedMode;
    if (scanSel && preset.recommendedMode) scanSel.value = preset.recommendedMode;
    if ((preset.endpoint || "") !== settingsDiscoveredEndpoint) {
      renderDiscoveredModels([], "");
    } else {
      syncDiscoveredModelsSelection();
    }
    setSettingsFeedback("", "");
  }

  function openSettingsModal(triggerEl) {
    const modal = document.getElementById("settings-modal");
    if (!modal) return;
    settingsModalTrigger = triggerEl || (typeof document !== "undefined" ? document.activeElement : null);
    settingsModalOpen = true;
    settingsLlmDirty = false;
    settingsGwDirty = false;
    settingsClearKeyPending = false;
    settingsResetEndpointPending = false;
    gwClearBillingSecretPending = false;
    gwClearMeteringSecretPending = false;
    switchSettingsTab("llm");
    setSettingsFeedback("", "");
    setGatewayFeedback("", "");
    syncSettingsForm();
    const epInput = document.getElementById("settings-endpoint-input");
    const curEp = epInput ? epInput.value.trim() : "";
    if (settingsDiscoveredEndpoint && curEp !== settingsDiscoveredEndpoint) {
      renderDiscoveredModels([], "");
    } else if (settingsDiscoveredModels.length > 0) {
      renderDiscoveredModels(settingsDiscoveredModels, settingsDiscoveredEndpoint);
    } else {
      renderDiscoveredModels([], "");
    }
    syncGatewaySettingsForm();
    modal.className = "modal-backdrop show";
    const closeBtn = document.getElementById("close-settings-btn");
    if (closeBtn && typeof closeBtn.focus === "function") closeBtn.focus();
    void apiJson("/api/settings/llm").then(({ body }) => {
      if (!settingsModalOpen) return;
      if (body && body.ok && body.data) {
        if (state) state.llmConfig = body.data;
        if (!settingsLlmDirty) {
          syncSettingsForm(body.data);
          if (settingsDiscoveredEndpoint && (body.data.endpoint || "") !== settingsDiscoveredEndpoint) {
            renderDiscoveredModels([], "");
          } else {
            syncDiscoveredModelsSelection();
          }
        }
      }
    }).catch(() => {});
    void apiJson("/api/settings/gateway").then(({ body }) => {
      if (!settingsModalOpen) return;
      if (body && body.ok && body.data && body.data.billingMode) {
        if (state) state.gatewayConfig = body.data;
        if (!settingsGwDirty) syncGatewaySettingsForm(body.data);
      }
    }).catch(() => {});
  }

  function closeSettingsModal() {
    const modal = document.getElementById("settings-modal");
    settingsModalOpen = false;
    const keyInput = document.getElementById("settings-apikey-input");
    if (keyInput) keyInput.type = "password";
    const toggleKeyBtn = document.getElementById("settings-toggle-apikey-btn");
    if (toggleKeyBtn) toggleKeyBtn.textContent = "显示";
    if (modal) modal.className = "modal-backdrop";
    const trig = settingsModalTrigger;
    settingsModalTrigger = null;
    if (trig && typeof trig.focus === "function") trig.focus();
  }

  function collectLlmFormProbePayload(includeModelId) {
    const modeSel = document.getElementById("settings-mode-select");
    const scanSel = document.getElementById("settings-scan-mode-select");
    const allowCustomCb = document.getElementById("settings-allow-custom-endpoint");
    const endpointInput = document.getElementById("settings-endpoint-input");
    const modelInput = document.getElementById("settings-model-input");
    const keyInput = document.getElementById("settings-apikey-input");
    return {
      ...(modeSel ? { mode: modeSel.value } : {}),
      ...(scanSel ? { defaultPrivacyMode: scanSel.value } : {}),
      ...(allowCustomCb ? { allowCustomEndpoint: Boolean(allowCustomCb.checked) } : {}),
      ...(endpointInput && endpointInput.value.trim() ? { endpoint: endpointInput.value.trim() } : {}),
      ...(includeModelId && modelInput && modelInput.value.trim() ? { modelId: modelInput.value.trim() } : {}),
      ...(keyInput && keyInput.value.trim() ? { apiKey: keyInput.value.trim() } : {}),
      ...(state && state.hasSession && state.sessionId ? { sessionId: state.sessionId } : {})
    };
  }

  function setSettingsProbeButtonsDisabled(disabled) {
    const testBtn = document.getElementById("settings-test-btn");
    const fetchBtn = document.getElementById("settings-fetch-models-btn");
    if (testBtn) testBtn.disabled = disabled;
    if (fetchBtn) fetchBtn.disabled = disabled;
  }

  async function fetchLlmModels() {
    if (settingsBusy) return;
    settingsBusy = true;
    setSettingsProbeButtonsDisabled(true);
    setSettingsFeedback("", "正在从接口获取可用模型列表…");
    try {
      const payload = collectLlmFormProbePayload(false);
      const { body } = await apiJson("/api/settings/llm/models", {
        method: "POST",
        body: JSON.stringify(payload)
      });
      if (!body || !body.ok || !body.data) {
        const msg = formatLlmErrorChinese((body && body.error && body.error.message) || "获取模型列表失败");
        setSettingsFeedback("bad", msg);
        return;
      }
      const d = body.data;
      const models = Array.isArray(d.models) ? d.models : [];
      if (models.length > 0) {
        renderDiscoveredModels(models, d.endpoint || payload.endpoint || "");
        const modelInput = document.getElementById("settings-model-input");
        if (modelInput && !modelInput.value.trim()) {
          selectDiscoveredModel(models[0]);
        }
        setSettingsFeedback("ok", "已获取 " + models.length + " 个可用模型（" + (d.latencyMs || 0) + "ms），请点击或下拉选择后保存");
      } else {
        renderDiscoveredModels([], "");
        if (d.reachable) {
          setSettingsFeedback("ok", (d.message || "接口已连通，但未返回可用模型列表") + " (" + (d.latencyMs || 0) + "ms)");
        } else {
          setSettingsFeedback("bad", "获取模型失败 · " + formatLlmErrorChinese(d.message || ("HTTP " + (d.status || "error"))) + " (" + (d.latencyMs || 0) + "ms)");
        }
      }
    } catch {
      setSettingsFeedback("bad", "获取模型列表请求失败");
    } finally {
      settingsBusy = false;
      setSettingsProbeButtonsDisabled(false);
    }
  }

  async function testLlmSettings() {
    if (settingsBusy) return;
    settingsBusy = true;
    setSettingsProbeButtonsDisabled(true);
    setSettingsFeedback("", "正在检查合规策略与接口连通性…");
    try {
      const payload = collectLlmFormProbePayload(true);
      const { body } = await apiJson("/api/settings/llm/test", {
        method: "POST",
        body: JSON.stringify(payload)
      });
      if (!body || !body.ok || !body.data) {
        const msg = formatLlmErrorChinese((body && body.error && body.error.message) || "连通性校验被拦截或失败");
        setSettingsFeedback("bad", msg);
        return;
      }
      const d = body.data;
      const discovered = Array.isArray(d.discoveredModels) ? d.discoveredModels : [];
      if (discovered.length > 0) {
        renderDiscoveredModels(discovered, d.endpoint || payload.endpoint || "");
      }
      if (d.reachable) {
        const modelInfo = discovered.length > 0
          ? (" · 发现模型：" + discovered.slice(0, 4).join(", "))
          : "";
        setSettingsFeedback("ok", "连通正常 · " + (d.message || ("HTTP " + (d.status || 200))) + " · " + (d.latencyMs || 0) + "ms" + modelInfo);
      } else {
        setSettingsFeedback("bad", "接口未就绪 · " + formatLlmErrorChinese(d.message || ("HTTP " + (d.status || "error"))) + " (" + (d.latencyMs || 0) + "ms)");
      }
    } catch {
      setSettingsFeedback("bad", "连通性测试请求失败");
    } finally {
      settingsBusy = false;
      setSettingsProbeButtonsDisabled(false);
    }
  }

  async function saveLlmSettings() {
    if (settingsBusy) return;
    const modeSel = document.getElementById("settings-mode-select");
    const scanSel = document.getElementById("settings-scan-mode-select");
    const allowCustomCb = document.getElementById("settings-allow-custom-endpoint");
    const endpointInput = document.getElementById("settings-endpoint-input");
    const modelInput = document.getElementById("settings-model-input");
    const keyInput = document.getElementById("settings-apikey-input");
    const saveBtn = document.getElementById("settings-save-btn");
    const nextMode = modeSel ? modeSel.value : "offline";
    const nextScanMode = scanSel ? scanSel.value : "offline";
    const rawEndpoint = endpointInput ? endpointInput.value.trim() : "";
    const rawModel = modelInput ? modelInput.value.trim() : "";
    const rawKey = keyInput ? keyInput.value.trim() : "";
    if (!rawModel) {
      setSettingsFeedback("bad", "请输入或选择模型名称 (Model ID)");
      return;
    }
    settingsBusy = true;
    if (saveBtn) saveBtn.disabled = true;
    try {
      const payload = {
        mode: nextMode,
        distillMode: nextMode,
        defaultPrivacyMode: nextScanMode,
        allowCustomEndpoint: Boolean(allowCustomCb && allowCustomCb.checked),
        ...(rawModel ? { modelId: rawModel } : {}),
        ...(settingsResetEndpointPending ? { resetEndpoint: true } : { endpoint: rawEndpoint }),
        ...(settingsClearKeyPending ? { clearApiKey: true } : rawKey ? { apiKey: rawKey } : {}),
        ...(state && state.hasSession && state.sessionId ? { sessionId: state.sessionId } : {})
      };
      const { body } = await apiJson("/api/settings/llm", {
        method: "POST",
        body: JSON.stringify(payload)
      });
      if (!body || !body.ok || !body.data) {
        const msg = formatLlmErrorChinese((body && body.error && body.error.message) || "保存设置失败");
        setSettingsFeedback("bad", msg);
        showToast(msg, "bad");
        return;
      }
      if (keyInput) {
        keyInput.value = "";
        keyInput.type = "password";
      }
      const toggleKeyBtn = document.getElementById("settings-toggle-apikey-btn");
      if (toggleKeyBtn) toggleKeyBtn.textContent = "显示";
      settingsLlmDirty = false;
      settingsClearKeyPending = false;
      settingsResetEndpointPending = false;
      if (state) {
        state.llmConfig = body.data;
        state.distillMode = body.data.distillMode;
        state.modelId = body.data.modelId;
      }
      launcherState.distillMode = body.data.distillMode;
      launcherState.scanChoice = body.data.defaultPrivacyMode || "offline";
      launcherState.scanChoiceTouched = true;
      closeSettingsModal();
      showToast("已保存外部模型与模式设置（已持久化）", "ok");
      await loadState();
    } catch {
      setSettingsFeedback("bad", "保存设置请求失败");
      showToast("保存设置请求失败", "bad");
    } finally {
      settingsBusy = false;
      if (saveBtn) saveBtn.disabled = false;
    }
  }

  async function saveGatewaySettings() {
    if (gwBusy) return;
    const saveBtn = document.getElementById("gw-save-btn");
    const parseIntInput = (id) => {
      const elNode = document.getElementById(id);
      if (!elNode) return undefined;
      const n = Number(elNode.value);
      return Number.isFinite(n) ? Math.trunc(n) : NaN;
    };
    const profileSel = document.getElementById("gw-profile-select");
    const modeSel = document.getElementById("gw-billing-mode");
    const billEp = document.getElementById("gw-billing-endpoint");
    const billSec = document.getElementById("gw-billing-secret");
    const metEp = document.getElementById("gw-metering-endpoint");
    const metSec = document.getElementById("gw-metering-secret");
    gwBusy = true;
    if (saveBtn) saveBtn.disabled = true;
    try {
      const rawBillSec = billSec ? billSec.value.trim() : "";
      const rawMetSec = metSec ? metSec.value.trim() : "";
      const payload = {
        ...(profileSel ? { profile: profileSel.value } : {}),
        ...(modeSel ? { billingMode: modeSel.value } : {}),
        maxRows: parseIntInput("gw-max-rows"),
        maxOffset: parseIntInput("gw-max-offset"),
        maxConcurrentPerCaller: parseIntInput("gw-max-concurrent"),
        maxRequestsPerMinute: parseIntInput("gw-max-rpm"),
        maxDailyCalls: parseIntInput("gw-max-daily-calls"),
        maxDailyRows: parseIntInput("gw-max-daily-rows"),
        ...(billEp ? { billingVerifyEndpoint: billEp.value.trim() } : {}),
        ...(gwClearBillingSecretPending ? { clearBillingSecret: true } : rawBillSec ? { billingSecret: rawBillSec } : {}),
        ...(metEp ? { meteringPushEndpoint: metEp.value.trim() } : {}),
        ...(gwClearMeteringSecretPending ? { clearMeteringSecret: true } : rawMetSec ? { meteringSecret: rawMetSec } : {}),
        ...(state && state.hasSession && state.sessionId ? { sessionId: state.sessionId } : {})
      };
      const { body } = await apiJson("/api/settings/gateway", {
        method: "POST",
        body: JSON.stringify(payload)
      });
      if (!body || !body.ok || !body.data) {
        const msg = (body && body.error && body.error.message) || "保存供数配置失败";
        setGatewayFeedback("bad", msg);
        showToast(msg, "bad");
        return;
      }
      if (billSec) billSec.value = "";
      if (metSec) metSec.value = "";
      settingsGwDirty = false;
      gwClearBillingSecretPending = false;
      gwClearMeteringSecretPending = false;
      if (state) state.gatewayConfig = body.data;
      syncGatewaySettingsForm(body.data);
      setGatewayFeedback("ok", "已保存对外供数与限流配置（已持久化）");
      showToast("已保存对外供数与限流配置", "ok");
    } catch {
      setGatewayFeedback("bad", "保存供数配置请求失败");
      showToast("保存供数配置请求失败", "bad");
    } finally {
      gwBusy = false;
      if (saveBtn) saveBtn.disabled = false;
    }
  }

  function resetOverviewDetails() {
    for (const key of ["matrix", "privacy"]) {
      const details = document.getElementById("overview-pane-" + key);
      if (details) details.open = false;
    }
    const overview = document.getElementById("overview-pane-summary");
    if (overview) overview.scrollTop = 0;
  }

  function switchDeliveryPane(nextPane) {
    if (!["sql", "verify", "export"].includes(nextPane)) return;
    deliveryPane = nextPane;
    for (const key of ["sql", "verify", "export"]) {
      const btn = document.getElementById("delivery-subtab-" + key);
      const pane = document.getElementById("delivery-pane-" + key);
      const isSelected = key === deliveryPane;
      if (btn) btn.setAttribute("aria-selected", isSelected ? "true" : "false");
      if (pane) {
        if (isSelected) pane.classList.remove("hidden");
        else pane.classList.add("hidden");
      }
    }
    if (deliveryPane === "verify" && state && state.hasSession && !lastVerify) {
      void runVerify(false);
    }
    if (deliveryPane === "export" && state && state.hasSession) {
      void loadMcpPreviewBestEffort();
    }
  }

  function switchDetailPane(nextPane) {
    if (!["plan", "diff", "evidence"].includes(nextPane)) return;
    detailPane = nextPane;
    for (const key of ["plan", "diff", "evidence"]) {
      const btn = document.getElementById("detail-subtab-" + key);
      const pane = document.getElementById("detail-pane-" + key);
      const isSelected = key === detailPane;
      if (btn) btn.setAttribute("aria-selected", isSelected ? "true" : "false");
      if (pane) {
        if (isSelected) pane.classList.remove("hidden");
        else pane.classList.add("hidden");
      }
    }
  }

  function switchTab(nextTab) {
    if (!["overview", "review", "delivery"].includes(nextTab)) return;
    activeTab = nextTab;
    const healthPill = document.getElementById("top-health");
    if (healthPill) {
      if (activeTab === "overview") healthPill.classList.add("hidden");
      else healthPill.classList.remove("hidden");
    }
    for (const id of ["overview", "review", "delivery"]) {
      const btn = document.getElementById("tab-btn-" + id);
      const panel = document.getElementById("tab-panel-" + id);
      const isSelected = id === activeTab;
      if (btn) {
        btn.setAttribute("aria-selected", isSelected ? "true" : "false");
        btn.setAttribute("tabindex", isSelected ? "0" : "-1");
      }
      if (panel) {
        if (isSelected) panel.classList.remove("hidden");
        else panel.classList.add("hidden");
      }
    }
    if (activeTab === "review" && selectedCaseId) {
      if (!evidenceCache.has(selectedCaseId)) void loadEvidenceFor(selectedCaseId);
      if (revealRawEvidence && !rawEvidenceCache.has(selectedCaseId)) void loadRawEvidenceFor(selectedCaseId);
    }
    if (activeTab === "delivery" && state && state.hasSession) {
      if (!lastVerify) void runVerify(false);
      void loadMcpPreviewBestEffort();
    }
  }

  function statusTone(status) {
    if (status === "APPROVED" || status === "AUTO_APPROVED" || status === "COMPILED") return "ok";
    if (status === "AWAITING_HUMAN" || status === "QUARANTINED" || status === "RULE_DRAFTED") return "warn";
    if (status === "REJECTED" || status === "STALE") return "bad";
    return "neutral";
  }

  function isPendingCase(c) {
    return Boolean(c && ["AWAITING_HUMAN", "DETECTED", "TRIALED", "RULE_DRAFTED"].includes(c.status));
  }

  function isBlockingPendingCase(c) {
    return isPendingCase(c);
  }

  function computeSessionKey(st) {
    if (!st || st.hasSession === false) return "launcher";
    return [st.sessionId || "", st.runId || "", st.sheetName || "", st.sourceSha256 || ""].join(":");
  }

  function isInsideElement(node, containerId) {
    if (!node) return false;
    if (node.id === containerId) return true;
    if (containerId === "main-tab-nav" && typeof node.id === "string" && node.id.startsWith("tab-btn-")) return true;
    if (typeof node.closest === "function") {
      try { if (node.closest("#" + containerId)) return true; } catch {}
    }
    let cur = node.parentNode || null;
    while (cur) {
      if (cur.id === containerId) return true;
      cur = cur.parentNode || null;
    }
    return false;
  }

  function resetSessionPanels() {
    expandedMatrixCols.clear();
    tablePreviewMode = "raw";
    revealRawEvidence = false;
    rawEvidenceLoading = false;
    rawEvidenceCache.clear();
    rawSourceView.loading = false;
    rawSourceView.loadedKey = "";
    rawSourceView.error = "";
    rawSourceView.q = "";
    rawSourceView.offset = 0;
    rawSourceView.limit = 50;
    rawSourceView.highlightRowId = null;
    rawSourceView.data = null;
    lastDeliveryArtifacts = [];
    lastPurificationManifest = null;
    mcpPreviewCache = { loadedForGen: -1, snippet: null, formats: [], selectedFormatId: "cherry-studio" };
    lastVerify = null;
    outboundOpen = false;
    rulesDrawerOpen = false;
    renderFilterCounts();
    renderRulesDrawer();
    closeRecheckModal(true);
    resetOverviewDetails();
    switchDeliveryPane("sql");
    detailPane = "plan";
    closeHelpModal();
    const dlList = document.getElementById("delivery-export-list");
    if (dlList) clearNode(dlList);
    const mcpPre = document.getElementById("mcp-preview-code");
    if (mcpPre) mcpPre.textContent = "等待读取可执行 MCP 配置…";
    const mcpFormatSelect = document.getElementById("mcp-format-select");
    if (mcpFormatSelect) mcpFormatSelect.value = "cherry-studio";
    const mcpFormatHint = document.getElementById("mcp-format-hint");
    if (mcpFormatHint) mcpFormatHint.textContent = "选择目标 AI 客户端后，预览和复制按钮会切换为对应配置格式。";
    const batchBox = document.getElementById("batch-recheck-result");
    if (batchBox) clearNode(batchBox);
    const recheckPath = document.getElementById("recheck-target-path");
    if (recheckPath) recheckPath.value = "";
    const tamperBox = document.getElementById("tamper-drill-result");
    if (tamperBox) {
      clearNode(tamperBox);
      tamperBox.appendChild(el("div", { className: "empty", textContent: "待运行" }));
    }
    const nerBox = document.getElementById("ner-sandbox-result");
    if (nerBox) clearNode(nerBox);
    const nerMeta = document.getElementById("ner-sandbox-meta");
    if (nerMeta) nerMeta.textContent = "";
    const probeBox = document.getElementById("probe-result");
    if (probeBox) clearNode(probeBox);
    syncDeliveryLayout();
    const verifyChecks = document.getElementById("verify-checks");
    if (verifyChecks) clearNode(verifyChecks);
    const chainStrip = document.getElementById("chain-strip");
    if (chainStrip) clearNode(chainStrip);
    renderOutboundDrawer(null);
  }

  function isYourCallCase(c) {
    if (!c) return false;
    if (c.status === "AWAITING_HUMAN" || c.status === "RULE_DRAFTED" || c.status === "REJECTED" || c.status === "STALE") {
      return true;
    }
    const gate = c.uiHints && c.uiHints.routingGate;
    return gate === "hold_for_human" && !["APPROVED", "AUTO_APPROVED", "QUARANTINED", "COMPILED", "ARCHIVED"].includes(c.status);
  }

  function canUndoCase(c) {
    if (!c) return false;
    if (Array.isArray(c.allowedTransitions)) return c.allowedTransitions.includes("AWAITING_HUMAN");
    return ["AUTO_APPROVED", "APPROVED", "QUARANTINED"].includes(c.status);
  }

  function getFilteredCases() {
    if (!state || !Array.isArray(state.cases)) return [];
    if (caseFilter === "pending") return state.cases.filter(isPendingCase);
    if (caseFilter === "resolved") return state.cases.filter((c) => !isPendingCase(c));
    return state.cases;
  }

  function getOrderedVisibleCases() {
    const filtered = getFilteredCases();
    const yourCall = filtered.filter(isYourCallCase);
    const autoResolved = filtered.filter((c) => !isYourCallCase(c));
    return [...yourCall, ...autoResolved];
  }

  function activeCase() {
    if (!state || !Array.isArray(state.cases)) return null;
    const visible = getOrderedVisibleCases();
    if (!visible.length) return null;
    return visible.find((c) => c.caseId === selectedCaseId) || null;
  }

  function canRejectCase(c) {
    if (!c) return false;
    return Array.isArray(c.allowedTransitions)
      ? (c.allowedTransitions.includes("REJECTED") || c.status === "REJECTED")
      : ["AWAITING_HUMAN", "AUTO_APPROVED", "APPROVED", "QUARANTINED", "REJECTED"].includes(c.status);
  }

  function selectCaseById(caseId) {
    if (!caseId) return;
    if (caseFilter !== "all" && !getOrderedVisibleCases().some((c) => c.caseId === caseId)) {
      caseFilter = "all";
    }
    selectedCaseId = caseId;
    detailPane = "plan";
    showNormalContrast = false;
    renderQueue();
    renderDetail();
    void loadEvidenceFor(caseId);
    if (revealRawEvidence) void loadRawEvidenceFor(caseId);
  }

  function stepCaseSelection(delta) {
    const ordered = getOrderedVisibleCases();
    if (!ordered.length) return;
    const curIdx = ordered.findIndex((c) => c.caseId === selectedCaseId);
    const nextIdx = curIdx < 0 ? 0 : (curIdx + delta + ordered.length) % ordered.length;
    selectCaseById(ordered[nextIdx].caseId);
  }

  function renderTopbar() {
    if (!state) return;
    const hasSession = state.hasSession !== false;
    const showLauncher = !hasSession || homeViewOpen;
    setElHidden("back-home-btn", showLauncher);
    setElHidden("source-info", showLauncher);
    setElHidden("main-tab-nav", showLauncher);
    setElHidden("top-health", showLauncher);
    setElHidden("studio-tabs-root", showLauncher);
    setElHidden("launcher-shell", !showLauncher);

    const brandBtn = document.getElementById("brand-home-btn");
    if (brandBtn) {
      brandBtn.setAttribute("data-home-nav", showLauncher ? "off" : "on");
      brandBtn.title = showLauncher ? "DataClinic 数诊" : "返回主页选表";
    }

    if (showLauncher) {
      setElHidden("scan-privacy-notice", true);
      if (state.distillMode && !launcherState.busy) {
        launcherState.distillMode = state.distillMode;
      }
      if (state.llmConfig && state.llmConfig.defaultPrivacyMode && !launcherState.busy && !launcherState.scanChoiceTouched) {
        launcherState.scanChoice = state.llmConfig.defaultPrivacyMode;
      }
      renderActiveLauncher();
      return;
    }

    const fileEl = document.getElementById("source-file");
    const tableSel = document.getElementById("active-table-select");
    const hashEl = document.getElementById("source-hash");
    const refsPill = document.getElementById("top-refs-pill");
    const sheetSel = document.getElementById("active-sheet-select");
    const healthPill = document.getElementById("top-health");
    const tabPending = document.getElementById("tab-pending-count");

    const tg = state.tableGroup && Array.isArray(state.tableGroup.tables) && state.tableGroup.tables.length > 1
      ? state.tableGroup
      : null;

    if (tableSel && fileEl) {
      if (tg) {
        clearNode(tableSel);
        for (const t of tg.tables) {
          const meta = [];
          if (typeof t.healthScore === "number") meta.push(t.healthScore.toFixed(0) + "分");
          if (typeof t.pendingCount === "number") meta.push("待裁 " + t.pendingCount);
          if (t.scanFallback) meta.push("离线诊断");
          else if (Array.isArray(t.privacyExclusions) && t.privacyExclusions.length) meta.push("AI 字段受限");
          const opt = el("option", { value: t.runId, textContent: (t.fileName || t.runId) + (meta.length ? " · " + meta.join(" · ") : "") });
          if (t.runId === (tg.activeRunId || state.runId)) opt.selected = true;
          tableSel.appendChild(opt);
        }
        tableSel.value = tg.activeRunId || state.runId || "";
        tableSel.classList.remove("hidden");
        fileEl.classList.add("hidden");
      } else {
        tableSel.classList.add("hidden");
        fileEl.classList.remove("hidden");
        fileEl.textContent = state.sourceFile || "未命名数据源";
        fileEl.title = state.sourceFile || "";
      }
    } else if (fileEl) {
      fileEl.textContent = state.sourceFile || "未命名数据源";
      fileEl.title = state.sourceFile || "";
    }

    const scanNotice = document.getElementById("scan-privacy-notice");
    if (scanNotice) {
      clearNode(scanNotice);
      const tables = tg ? tg.tables : [{
        fileName: state.sourceFile || "当前表",
        scanFallback: state.scanFallback,
        privacyExclusions: state.privacyExclusions
      }];
      const affected = tables.filter((t) => t.scanFallback || (Array.isArray(t.privacyExclusions) && t.privacyExclusions.length));
      if (affected.length) {
        const summary = affected.map((t) => (t.fileName || "当前表") + (t.scanFallback ? "：离线诊断（AI 未完成）" : "：AI 字段受限")).join("；");
        const details = el("details", {}, [el("summary", { textContent: summary + " · 查看原因与处理" })]);
        for (const t of affected) {
          if (t.scanFallback) {
            const f = t.scanFallback;
            const location = [f.sourceFile || (f.tableRole === "reference" ? f.tableAlias : ""), f.column].filter(Boolean).join(" · ");
            const reason = f.location === "reference_privacy_detector" ? "隐私检测未完成" : "隐私出域检查未通过";
            details.appendChild(el("p", { textContent: (t.fileName || "当前表") + "：" + reason + "，" + (f.aiStatus === "skipped" ? "AI 已跳过" : "AI 未完成") + "，已改用确定性离线诊断。" + (location ? "涉及 " + location + "。" : "") + "未通过隐私闸门的内容未发送。" }));
          }
          for (const item of Array.isArray(t.privacyExclusions) ? t.privacyExclusions : []) {
            details.appendChild(el("p", { textContent: (t.fileName || "当前表") + "：AI 无法查看参照表 " + item.sourceFile + "（" + item.tableAlias + "）的“" + item.column + "”字段；其他表的同名字段也会保守屏蔽。" }));
          }
        }
        details.appendChild(el("p", { textContent: "可在数据副本中检查并处理相关字段后，重新运行 AI 诊断。" }));
        scanNotice.appendChild(details);
        scanNotice.classList.remove("hidden");
      } else {
        scanNotice.classList.add("hidden");
      }
    }

    const shortSha = (state.sourceSha256 || "").slice(0, 10);
    if (hashEl) {
      hashEl.textContent = shortSha;
      hashEl.classList.add("hidden");
    }
    if (fileEl && shortSha) {
      fileEl.title = (state.sourceFile || "") + " (" + shortSha + ")";
    }
    if (tableSel && shortSha) {
      tableSel.title = (state.sourceFile || "当前表") + " · 哈希: " + shortSha;
    }
    if (refsPill) {
      const refs = Array.isArray(state.referenceTables) ? state.referenceTables : [];
      if (!tg && refs.length > 0) {
        refsPill.textContent = "关联 +" + refs.length;
        refsPill.title = refs.map((r) => r.alias + ": " + r.sourceFile + " (" + r.rowCount + "行)").join("\\n");
        refsPill.classList.remove("hidden");
      } else {
        refsPill.textContent = "";
        refsPill.title = "";
        refsPill.classList.add("hidden");
      }
    }
    if (sheetSel) {
      const sheets = Array.isArray(state.availableSheets) ? state.availableSheets : [];
      if (sheets.length > 1) {
        clearNode(sheetSel);
        for (const s of sheets) {
          const opt = el("option", { value: s, textContent: "Sheet: " + s });
          if (s === state.sheetName) opt.selected = true;
          sheetSel.appendChild(opt);
        }
        sheetSel.classList.remove("hidden");
      } else {
        sheetSel.classList.add("hidden");
      }
    }
    if (healthPill) {
      const h = state.healthIndex;
      const score = h && typeof h.score === "number" ? h.score : (h && typeof h.data_health_index === "number" ? h.data_health_index : null);
      const grade = h && h.grade ? h.grade : "";
      healthPill.textContent = score !== null ? "健康度 " + score.toFixed(1) + (grade ? " · " + grade : "") : "健康度 —";
      healthPill.className = "pill " + (score === null ? "neutral" : score >= 90 ? "ok" : score >= 75 ? "accent" : score >= 60 ? "warn" : "bad");
      if (activeTab === "overview") healthPill.classList.add("hidden");
      else healthPill.classList.remove("hidden");
    }
    const pending = Array.isArray(state.cases) ? state.cases.filter(isPendingCase).length : 0;
    if (tabPending) {
      tabPending.textContent = String(pending);
      tabPending.className = "tab-count" + (pending > 0 ? " has-pending" : "");
    }
    if (state.sourceDrift) {
      showAlertBanner("SOURCE_HASH_DRIFT · 源文件已变更或丢失，请重新扫描");
    }
  }

  function normalizeHealthModel(h) {
    if (!h || typeof h !== "object") return null;
    const score = typeof h.score === "number" ? h.score : (typeof h.data_health_index === "number" ? h.data_health_index : 0);
    const grade = h.grade || (score >= 90 ? "A" : score >= 75 ? "B" : score >= 60 ? "C" : "D");
    const afterRaw = h.afterEstimate || h.after_governance_estimate || null;
    const afterScore = afterRaw && typeof afterRaw.score === "number" ? afterRaw.score : null;
    const afterGrade = afterRaw && afterRaw.grade ? afterRaw.grade : null;
    const potentialRaw = h.potentialAfterAllResolved || null;
    const potentialScore = potentialRaw && typeof potentialRaw.score === "number" ? potentialRaw.score : null;
    const potentialGrade = potentialRaw && potentialRaw.grade ? potentialRaw.grade : null;
    let dims = [];
    if (Array.isArray(h.dimensions) && h.dimensions.length) {
      dims = h.dimensions.map((d) => ({
        label: DIM_LABEL_MAP[d.key] || DIM_LABEL_MAP[d.label] || d.label || "指标",
        score: typeof d.score === "number" ? d.score : 0
      }));
    } else {
      const sm = h.subMetrics || h.sub_metrics;
      if (sm && typeof sm === "object") {
        for (const [k, label] of Object.entries(DIM_LABEL_MAP)) {
          if (typeof sm[k] === "number") dims.push({ label, score: sm[k] });
        }
      }
    }
    const complianceNotice = h.complianceNotice || h.compliance_notice || DEFAULT_COMPLIANCE_NOTICE;
    return { score, grade, afterScore, afterGrade, potentialScore, potentialGrade, dims, complianceNotice };
  }

  function renderHealthGaugeSvg(model) {
    const score = model ? Math.max(0, Math.min(100, model.score)) : 0;
    const after = model && model.afterScore !== null ? Math.max(0, Math.min(100, model.afterScore)) : null;
    const cx = 76, cy = 84, r = 58;
    const circ = Math.PI * r;
    const beforeDash = (score / 100) * circ;
    const toneColor = !model ? "var(--muted)" : score >= 90 ? "var(--ok)" : score >= 75 ? "var(--primary)" : score >= 60 ? "var(--warn)" : "var(--bad)";
    const arcD = "M " + (cx - r) + " " + cy + " A " + r + " " + r + " 0 0 1 " + (cx + r) + " " + cy;

    const svg = svgEl("svg", {
      class: "health-gauge-svg",
      viewBox: "0 0 152 112",
      role: "img",
      "aria-label": model ? ("数据健康度 " + score.toFixed(1) + " 分 " + model.grade + " 级") : "暂无健康度数据"
    });

    svg.appendChild(svgEl("path", {
      d: arcD,
      fill: "none",
      stroke: "var(--surface-alt)",
      "stroke-width": "11",
      "stroke-linecap": "round"
    }));

    if (after !== null && after > score) {
      const afterDash = (after / 100) * circ;
      svg.appendChild(svgEl("path", {
        d: arcD,
        fill: "none",
        stroke: "var(--ok)",
        "stroke-opacity": "0.35",
        "stroke-width": "11",
        "stroke-linecap": "round",
        "stroke-dasharray": afterDash.toFixed(1) + " " + circ.toFixed(1)
      }));
    }

    if (model) {
      svg.appendChild(svgEl("path", {
        d: arcD,
        fill: "none",
        stroke: toneColor,
        "stroke-width": "11",
        "stroke-linecap": "round",
        "stroke-dasharray": beforeDash.toFixed(1) + " " + circ.toFixed(1)
      }));
    }

    svg.appendChild(svgEl("text", {
      x: String(cx),
      y: String(cy - 14),
      "text-anchor": "middle",
      fill: "var(--fg)",
      "font-size": "24",
      "font-weight": "700",
      textContent: model ? score.toFixed(1) : "—"
    }));

    svg.appendChild(svgEl("text", {
      x: String(cx),
      y: String(cy + 8),
      "text-anchor": "middle",
      fill: toneColor,
      "font-size": "12",
      "font-weight": "700",
      textContent: model ? ("等级 " + model.grade) : "待体检"
    }));

    return svg;
  }

  function renderOverviewTab() {
    if (!state) return;

    const gaugeWrap = document.getElementById("health-gauge-wrap");
    const afterMeta = document.getElementById("health-after-meta");
    const hDims = document.getElementById("health-dims");
    const noticeEl = document.getElementById("health-compliance-notice");
    const hGradePill = document.getElementById("health-grade-pill");
    const model = normalizeHealthModel(state.healthIndex);

    if (gaugeWrap) {
      clearNode(gaugeWrap);
      gaugeWrap.appendChild(renderHealthGaugeSvg(model));
    }
    if (hGradePill) {
      hGradePill.textContent = model ? ("基线 " + model.score.toFixed(1) + " · " + model.grade) : "待体检";
      hGradePill.className = "pill " + (!model ? "neutral" : model.score >= 90 ? "ok" : model.score >= 75 ? "accent" : model.score >= 60 ? "warn" : "bad");
    }
    if (afterMeta) {
      clearNode(afterMeta);
      if (model && model.afterScore !== null) {
        const lift = Number((model.afterScore - model.score).toFixed(1));
        if (model.potentialScore !== null) {
          const potLift = Number((model.potentialScore - model.score).toFixed(1));
          afterMeta.appendChild(el("span", { textContent: "基线 " + model.score.toFixed(1) + " → 自动 " + model.afterScore.toFixed(1) }));
          afterMeta.appendChild(el("span", {
            className: "pill " + (lift > 0 ? "ok" : "neutral"),
            textContent: (lift >= 0 ? "+" : "") + lift.toFixed(1)
          }));
          afterMeta.appendChild(el("span", {
            className: "pill accent",
            textContent: "全拍板预期 " + model.potentialScore.toFixed(1) + (model.potentialGrade ? " · " + model.potentialGrade : "") + " (" + (potLift >= 0 ? "+" : "") + potLift.toFixed(1) + ")"
          }));
        } else {
          afterMeta.appendChild(el("span", { textContent: "治理后预估 " + model.afterScore.toFixed(1) + (model.afterGrade ? " · " + model.afterGrade : "") }));
          afterMeta.appendChild(el("span", {
            className: "pill " + (lift > 0 ? "ok" : "neutral"),
            textContent: (lift >= 0 ? "+" : "") + lift.toFixed(1)
          }));
        }
      }
    }
    if (hDims) {
      clearNode(hDims);
      const dims = model && model.dims.length ? model.dims : [
        { label: "元数据对齐", score: null },
        { label: "模式完整性", score: null },
        { label: "格式一致性", score: null },
        { label: "拓扑与约束", score: null }
      ];
      for (const d of dims) {
        const pct = typeof d.score === "number" ? Math.max(0, Math.min(100, d.score)) : 0;
        const fill = el("i");
        fill.style.width = pct + "%";
        hDims.appendChild(el("div", { className: "dim-row" }, [
          el("span", { className: "dim-label", textContent: d.label }),
          el("div", { className: "dim-track" }, [fill]),
          el("span", { className: "dim-val", textContent: typeof d.score === "number" ? String(Math.round(d.score)) : "—" })
        ]));
      }
    }
    if (noticeEl) {
      noticeEl.textContent = model ? model.complianceNotice : DEFAULT_COMPLIANCE_NOTICE;
    }

    const c = state.conservation || { raw: 0, clean: 0, quarantined: 0, deduplicated: 0 };
    const eq = document.getElementById("conservation-eq");
    const bar = document.getElementById("conservation-bar");
    const legend = document.getElementById("conservation-legend");
    const eqStatus = document.getElementById("conservation-status");
    const balanced = (c.raw || 0) === ((c.clean || 0) + (c.quarantined || 0) + (c.deduplicated || 0));

    if (eqStatus) {
      eqStatus.textContent = balanced ? "守恒通过" : "守恒偏差";
      eqStatus.className = "pill " + (balanced ? "ok" : "bad");
    }
    if (eq && bar && legend) {
      clearNode(eq);
      eq.appendChild(el("span", { textContent: fmtNum(c.raw) }));
      eq.appendChild(el("span", { className: "op", textContent: "=" }));
      eq.appendChild(el("span", { className: "ok", textContent: fmtNum(c.clean) }));
      eq.appendChild(el("span", { className: "op", textContent: "+" }));
      eq.appendChild(el("span", { className: "warn", textContent: fmtNum(c.quarantined) }));
      if ((c.deduplicated || 0) > 0) {
        eq.appendChild(el("span", { className: "op", textContent: "+" }));
        eq.appendChild(el("span", { className: "info", textContent: fmtNum(c.deduplicated) }));
      }
      clearNode(bar);
      const denom = Math.max(1, c.raw || 0);
      for (const [cls, val] of [["seg-clean", c.clean || 0], ["seg-quar", c.quarantined || 0], ["seg-dedup", c.deduplicated || 0]]) {
        if (val <= 0) continue;
        const seg = el("div", { className: cls });
        seg.style.width = ((val / denom) * 100).toFixed(2) + "%";
        bar.appendChild(seg);
      }
      clearNode(legend);
      legend.appendChild(el("span", { textContent: "洁净 " + fmtNum(c.clean) }));
      legend.appendChild(el("span", { textContent: "隔离 " + fmtNum(c.quarantined) }));
      legend.appendChild(el("span", { textContent: "去重 " + fmtNum(c.deduplicated) }));
    }

    const exclWrap = document.getElementById("excluded-cols-list");
    const exclCount = document.getElementById("excluded-cols-count");
    const excluded = Array.isArray(state.excludedColumns) ? state.excludedColumns : [];
    if (exclCount) exclCount.textContent = excluded.length + " 列";
    if (exclWrap) {
      clearNode(exclWrap);
      if (!excluded.length) {
        exclWrap.appendChild(el("span", { className: "muted", textContent: "未检出需剥离敏感列" }));
      } else {
        for (const col of excluded) {
          exclWrap.appendChild(el("span", { className: "sensitive-column", textContent: col }));
        }
      }
    }

    const modePill = document.getElementById("outbound-mode-pill");
    if (modePill) {
      const m = state.privacyMode || "offline";
      modePill.textContent = m === "offline" ? "纯离线 · 0 外联" : m;
      modePill.className = "pill " + (m === "offline" ? "ok" : "accent");
    }

    const nerPill = document.getElementById("ner-status-pill");
    if (nerPill) {
      const ns = state.nerStatus;
      if (ns && typeof ns === "object") {
        const isOnnx = ns.available === true || ns.engine === "onnx-local";
        nerPill.textContent = isOnnx
          ? "ONNX 本地模型就绪"
          : (ns.modelDirPresent ? "正则规则回退（模型未加载）" : "正则规则回退");
        nerPill.className = "pill " + (isOnnx ? "ok" : "warn");
      } else {
        nerPill.textContent = "正则规则回退";
        nerPill.className = "pill neutral";
      }
    }

    const cases = Array.isArray(state.cases) ? state.cases : [];
    const pendingCases = cases.filter(isPendingCase);
    const overviewGateStatus = document.getElementById("overview-gate-status");
    if (overviewGateStatus) overviewGateStatus.textContent = state.gateAvailable ? "闸门已编译" : "闸门待编译";
    const nextReviewBtn = document.getElementById("overview-next-review-btn");
    if (nextReviewBtn) {
      nextReviewBtn.textContent = pendingCases.length > 0
        ? ("查看 " + pendingCases.length + " 项待裁决 →")
        : "前往裁决与编译 →";
    }
    const deliveryGatePill = document.getElementById("delivery-gate-pill");
    if (deliveryGatePill) {
      deliveryGatePill.textContent = state.gateAvailable ? "闸门已编译" : "闸门待编译";
      deliveryGatePill.className = "pill " + (state.gateAvailable ? "ok" : "neutral");
    }

    renderColumnQualityMatrix();
    renderTablePreviewCard();
  }

  function formatPrivacyDisposition(disp, isSensitive) {
    if (disp === "excluded" || (!disp && isSensitive)) return { label: "EXCLUDE 物理剥离", tone: "bad" };
    if (disp === "free_text_ner") return { label: "37M 净化", tone: "warn" };
    if (disp === "allowed_exposed") return { label: "人工批准放行", tone: "accent" };
    return { label: "安全放行", tone: "ok" };
  }

  function renderColumnQualityMatrix() {
    const wrap = document.getElementById("column-quality-matrix");
    const countEl = document.getElementById("column-matrix-count");
    if (!wrap || !state) return;
    clearNode(wrap);

    const excludedSet = new Set(Array.isArray(state.excludedColumns) ? state.excludedColumns : []);
    const allCases = Array.isArray(state.cases) ? state.cases : [];
    const caseById = new Map();
    const caseByCol = new Map();
    for (const c of allCases) {
      caseById.set(c.caseId, c);
      const cols = [];
      if (Array.isArray(c.columns)) cols.push(...c.columns);
      if (c.columnProfile && c.columnProfile.name) cols.push(c.columnProfile.name);
      for (const col of cols) {
        if (!caseByCol.has(col)) caseByCol.set(col, []);
        if (!caseByCol.get(col).some((x) => x.caseId === c.caseId)) {
          caseByCol.get(col).push(c);
        }
      }
    }

    const tableLevelIds = Array.isArray(state.tableLevelCaseIds) ? state.tableLevelCaseIds : [];
    if (tableLevelIds.length) {
      const chips = tableLevelIds.map((cid) => {
        const c = caseById.get(cid);
        return el("button", {
          type: "button",
          className: "chip-btn",
          textContent: (c ? (c.title || c.findingId || cid) : cid) + (c && isPendingCase(c) ? " · 待裁" : ""),
          onClick: () => {
            selectCaseById(cid);
            switchTab("review");
          }
        });
      });
      wrap.appendChild(el("div", { className: "table-level-banner", id: "table-level-banner" }, [
        el("span", { textContent: "表级病灶（不计入单列误判，共 " + tableLevelIds.length + " 项）" }),
        el("div", { className: "chip-row" }, chips)
      ]));
    }

    const rows = [];
    const seen = new Set();
    const rawCols = Array.isArray(state.columnSummaries)
      ? state.columnSummaries
      : Array.isArray(state.columns)
        ? state.columns
        : (state.profile && Array.isArray(state.profile.columns) ? state.profile.columns : []);

    for (const col of rawCols) {
      const name = col.name || col.column;
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const nullCount = (col.nullCount || 0) + (col.emptyCount || 0);
      const explicitIds = Array.isArray(col.directCaseIds)
        ? col.directCaseIds
        : Array.isArray(col.caseIds)
          ? col.caseIds
          : null;
      const linkedCases = explicitIds !== null
        ? explicitIds.map((id) => caseById.get(id)).filter(Boolean)
        : (caseByCol.get(name) || []);
      const sensitive = Boolean(col.isSensitive || excludedSet.has(name));
      rows.push({
        name,
        type: col.inferredType || col.type || "text",
        missingText: typeof col.missingPct === "number" ? col.missingPct.toFixed(1) + "%" : fmtNum(nullCount),
        distinctText: typeof col.distinctCount === "number" ? fmtNum(col.distinctCount) : "—",
        sensitive,
        disposition: col.privacyDisposition || (sensitive ? "excluded" : "safe"),
        privacyReasons: Array.isArray(col.privacyReasons) ? col.privacyReasons : [],
        topValues: Array.isArray(col.topValues) ? col.topValues : [],
        patternSketch: Array.isArray(col.patternSketch) ? col.patternSketch : [],
        samplePreview: Array.isArray(col.samplePreview) ? col.samplePreview : [],
        linkedCases,
        hasRichDetail: Boolean(
          (Array.isArray(col.patternSketch) && col.patternSketch.length) ||
          (Array.isArray(col.topValues) && col.topValues.length) ||
          (Array.isArray(col.privacyReasons) && col.privacyReasons.length) ||
          (Array.isArray(col.samplePreview) && col.samplePreview.length) ||
          linkedCases.length
        )
      });
    }

    if (!rows.length) {
      for (const c of allCases) {
        const cp = c.columnProfile;
        if (cp && cp.name && !seen.has(cp.name)) {
          seen.add(cp.name);
          const sensitive = excludedSet.has(cp.name);
          rows.push({
            name: cp.name,
            type: cp.inferredType || "text",
            missingText: fmtNum((cp.nullCount || 0) + (cp.emptyCount || 0)),
            distinctText: fmtNum(cp.distinctCount || 0),
            sensitive,
            disposition: sensitive ? "excluded" : "safe",
            privacyReasons: [],
            topValues: Array.isArray(cp.topValues) ? cp.topValues : [],
            patternSketch: [],
            samplePreview: [],
            linkedCases: caseByCol.get(cp.name) || [c],
            hasRichDetail: true
          });
        }
      }
      for (const colName of excludedSet) {
        if (seen.has(colName)) continue;
        seen.add(colName);
        rows.push({
          name: colName,
          type: "PII",
          missingText: "—",
          distinctText: "已脱敏",
          sensitive: true,
          disposition: "excluded",
          privacyReasons: [],
          topValues: [],
          patternSketch: [],
          samplePreview: [],
          linkedCases: caseByCol.get(colName) || [],
          hasRichDetail: false
        });
      }
    }

    if (countEl) countEl.textContent = rows.length + " 列";
    if (!rows.length) {
      wrap.appendChild(el("div", { className: "empty", textContent: "当前表无异常或敏感列摘要" }));
      return;
    }

    const thead = el("thead", {}, [
      el("tr", {}, [
        el("th", { textContent: "列名" }),
        el("th", { textContent: "类型" }),
        el("th", { textContent: "空值/缺失" }),
        el("th", { textContent: "唯一值" }),
        el("th", { textContent: "隐私处置与病灶" })
      ])
    ]);
    const tbodyNodes = [];
    for (const r of rows) {
      const dispMeta = formatPrivacyDisposition(r.disposition, r.sensitive);
      const statusNodes = [el("span", { className: "pill " + dispMeta.tone, textContent: dispMeta.label })];
      if (r.linkedCases.length) {
        const pendingCnt = r.linkedCases.filter(isPendingCase).length;
        statusNodes.push(el("span", {
          className: "pill " + (pendingCnt > 0 ? "warn" : "ok"),
          textContent: pendingCnt > 0 ? ("待裁 " + pendingCnt + " 项") : ("已处理 " + r.linkedCases.length + " 项")
        }));
      }
      const isExpanded = expandedMatrixCols.has(r.name);
      if (r.hasRichDetail) {
        statusNodes.push(el("button", {
          type: "button",
          className: "btn sm matrix-expand-btn",
          "aria-expanded": isExpanded ? "true" : "false",
          textContent: isExpanded ? "收起 ▴" : "详情 ▾",
          onClick: (ev) => {
            if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
            if (expandedMatrixCols.has(r.name)) expandedMatrixCols.delete(r.name);
            else expandedMatrixCols.add(r.name);
            renderColumnQualityMatrix();
          }
        }));
      }
      const tr = el("tr", {
        className: r.linkedCases.length ? "matrix-row-clickable" : (r.hasRichDetail ? "matrix-row-expandable" : ""),
        onClick: r.linkedCases.length
          ? () => {
              selectCaseById(r.linkedCases[0].caseId);
              switchTab("review");
            }
          : r.hasRichDetail
            ? () => {
                if (expandedMatrixCols.has(r.name)) expandedMatrixCols.delete(r.name);
                else expandedMatrixCols.add(r.name);
                renderColumnQualityMatrix();
              }
            : undefined
      }, [
        el("td", {}, [el("code", { className: "mono-tag", textContent: r.name })]),
        el("td", { textContent: r.type }),
        el("td", { className: "tabular", textContent: r.missingText }),
        el("td", { className: "tabular", textContent: r.distinctText }),
        el("td", {}, [el("div", { className: "chip-list" }, statusNodes)])
      ]);
      tbodyNodes.push(tr);

      if (isExpanded) {
        const detailCols = [];
        if (r.patternSketch.length) {
          detailCols.push(el("div", { className: "kv-card" }, [
            el("div", { className: "kv-k", textContent: "格式簇分布 (Pattern Sketch)" }),
            el("div", { className: "chip-list" }, r.patternSketch.slice(0, 6).map((p) =>
              el("span", {
                className: "mono-tag",
                textContent: p.pattern + " · " + fmtNum(p.count) + " (" + Math.round((p.ratio || 0) * 100) + "%)"
              })
            ))
          ]));
        }
        if (r.topValues.length) {
          detailCols.push(el("div", { className: "kv-card" }, [
            el("div", { className: "kv-k", textContent: "高频分布 Top-K" }),
            el("div", { className: "chip-list" }, r.topValues.slice(0, 5).map((tv) =>
              el("span", {
                className: "pill neutral",
                textContent: (tv.value === "" ? "(空)" : String(tv.value)) + " ×" + fmtNum(tv.count)
              })
            ))
          ]));
        }
        if (r.privacyReasons.length || r.samplePreview.length) {
          detailCols.push(el("div", { className: "kv-card" }, [
            el("div", { className: "kv-k", textContent: "脱敏归因与脱敏抽样" }),
            r.privacyReasons.length
              ? el("div", { className: "kv-v", textContent: r.privacyReasons.join("；") })
              : null,
            r.samplePreview.length
              ? el("div", { className: "chip-list" }, r.samplePreview.slice(0, 4).map((sp) =>
                  el("code", { className: "mono-tag", textContent: "#" + sp.rowId + " " + String(sp.value) })
                ))
              : null
          ]));
        }
        if (r.linkedCases.length) {
          detailCols.push(el("div", { className: "kv-card" }, [
            el("div", { className: "kv-k", textContent: "关联病灶案卷" }),
            el("div", { className: "chip-row" }, r.linkedCases.map((lc) =>
              el("button", {
                type: "button",
                className: "chip-btn",
                textContent: (lc.title || lc.caseId) + " → 裁决",
                onClick: () => {
                  selectCaseById(lc.caseId);
                  switchTab("review");
                }
              })
            ))
          ]));
        }
        tbodyNodes.push(el("tr", { className: "matrix-detail-tr" }, [
          el("td", { colspan: "5" }, [
            el("div", { className: "matrix-detail-box" }, [
              el("div", { className: "matrix-detail-grid" }, detailCols)
            ])
          ])
        ]));
      }
    }
    wrap.appendChild(el("div", { className: "table-wrap" }, [el("table", {}, [thead, el("tbody", {}, tbodyNodes)])]));
  }

  async function loadRawSourceRows(opts) {
    if (!state || state.hasSession === false) return;
    const reqGen = sessionGen;
    const o = opts || {};
    if (typeof o.q === "string") rawSourceView.q = o.q;
    if (typeof o.limit === "number") rawSourceView.limit = o.limit;
    if (typeof o.offset === "number") rawSourceView.offset = Math.max(0, o.offset);
    if (typeof o.rowId === "number" && o.rowId >= 1) rawSourceView.highlightRowId = o.rowId;
    else if (Object.prototype.hasOwnProperty.call(o, "offset") || Object.prototype.hasOwnProperty.call(o, "q")) {
      rawSourceView.highlightRowId = null;
    }
    rawSourceView.loading = true;
    rawSourceView.error = "";
    renderTablePreviewCard();
    const qs = [
      "offset=" + encodeURIComponent(String(rawSourceView.offset)),
      "limit=" + encodeURIComponent(String(rawSourceView.limit))
    ];
    if (rawSourceView.q.trim()) qs.push("q=" + encodeURIComponent(rawSourceView.q.trim()));
    if (typeof o.rowId === "number" && o.rowId >= 1) qs.push("rowId=" + encodeURIComponent(String(o.rowId)));
    try {
      const { body } = await apiJson("/api/session/raw-rows?" + qs.join("&"));
      if (reqGen !== sessionGen) return;
      if (!body || !body.ok || !body.data) {
        rawSourceView.error = (body && body.error && body.error.message) || "加载原表数据失败";
        rawSourceView.loading = false;
        renderTablePreviewCard();
        return;
      }
      rawSourceView.data = body.data;
      rawSourceView.offset = typeof body.data.offset === "number" ? body.data.offset : 0;
      if (typeof body.data.limit === "number") rawSourceView.limit = body.data.limit;
      rawSourceView.loadedKey = computeSessionKey(state);
      rawSourceView.loading = false;
      renderTablePreviewCard();
    } catch {
      if (reqGen !== sessionGen) return;
      rawSourceView.loading = false;
      rawSourceView.error = "加载原表数据请求失败";
      renderTablePreviewCard();
    }
  }

  async function openOriginalSourceFile(action) {
    if (!state || state.hasSession === false) return;
    try {
      const { body } = await apiJson("/api/session/open-source", {
        method: "POST",
        body: JSON.stringify({ action: action === "reveal" ? "reveal" : "open" })
      });
      if (!body || !body.ok) {
        showToast((body && body.error && body.error.message) || "无法在系统内打开原表文件", "bad");
        return;
      }
      showToast(action === "reveal" ? "已在访达定位原文件" : "已调用系统应用打开原文件", "ok");
    } catch {
      showToast("调用系统打开原文件失败", "bad");
    }
  }

  function buildSampleDataTable(rows, displayCols, excludedSet, isClean, maxRows) {
    const thead = el("thead", {}, [
      el("tr", {}, displayCols.map((col) => {
        const isExcl = !isClean && excludedSet.has(col);
        return el("th", {
          className: isExcl ? "preview-col-excluded" : "",
          textContent: isExcl ? col + " (敏感列)" : col
        });
      }))
    ]);
    const tbody = el("tbody", {}, rows.slice(0, maxRows || 8).map((row) =>
      el("tr", {}, displayCols.map((col) => {
        const isExcl = !isClean && excludedSet.has(col);
        const val = row[col];
        return el("td", {
          className: isExcl ? "preview-col-excluded" : "",
          textContent: val === null || val === undefined ? "NULL" : String(val)
        });
      }))
    ));
    return el("div", { className: "table-wrap" }, [el("table", { className: "mono-table" }, [thead, tbody])]);
  }

  function jumpToRawSourceTab(targetRowId) {
    if (!state || state.hasSession === false) return;
    tablePreviewMode = "source";
    switchTab("overview");
    const preview = document.getElementById("overview-pane-preview");
    if (preview && typeof preview.scrollIntoView === "function") preview.scrollIntoView({ block: "start" });
    const num = parsePositiveRowId(targetRowId);
    if (num !== null) {
      void loadRawSourceRows({ rowId: num, q: "" });
    } else {
      rawSourceView.highlightRowId = null;
      void loadRawSourceRows({ offset: 0 });
    }
  }

  function renderTablePreviewCard() {
    const card = document.getElementById("table-preview-card");
    const body = document.getElementById("table-preview-body");
    const metaEl = document.getElementById("table-preview-meta");
    const rawBtn = document.getElementById("preview-mode-raw");
    const cleanBtn = document.getElementById("preview-mode-clean");
    const srcBtn = document.getElementById("preview-mode-source");
    const rawSourceActions = document.getElementById("raw-source-actions");
    if (!card || !body) return;

    const tp = state && state.tablePreview ? state.tablePreview : null;
    if (rawBtn) rawBtn.setAttribute("aria-selected", tablePreviewMode === "raw" ? "true" : "false");
    if (cleanBtn) cleanBtn.setAttribute("aria-selected", tablePreviewMode === "clean" ? "true" : "false");
    if (srcBtn) srcBtn.setAttribute("aria-selected", tablePreviewMode === "source" ? "true" : "false");
    if (rawSourceActions) {
      if (tablePreviewMode === "source") rawSourceActions.classList.remove("hidden");
      else rawSourceActions.classList.add("hidden");
    }

    if (tablePreviewMode === "source") {
      if (!state || state.hasSession === false) {
        card.classList.add("hidden");
        clearNode(body);
        return;
      }
      card.classList.remove("hidden");

      const d = rawSourceView.data;
      const totalRows = d && typeof d.totalRows === "number" ? d.totalRows : 0;
      const filteredRows = d && typeof d.filteredRows === "number" ? d.filteredRows : totalRows;
      const rows = d && Array.isArray(d.rows) ? d.rows : [];
      const cols = d && Array.isArray(d.columns) ? d.columns : [];
      const exclSet = new Set(d && Array.isArray(d.excludedColumns) ? d.excludedColumns : (Array.isArray(state.excludedColumns) ? state.excludedColumns : []));
      const startRow = filteredRows === 0 ? 0 : rawSourceView.offset + 1;
      const endRow = filteredRows === 0 ? 0 : Math.min(filteredRows, rawSourceView.offset + rows.length);

      if (metaEl) {
        metaEl.textContent = rawSourceView.loading
          ? "正在读取本机原始数据…"
          : ("原始未脱敏数据 · 第 " + fmtNum(startRow) + "–" + fmtNum(endRow) + " 行 / 共 " + fmtNum(filteredRows) + " 行" +
              (rawSourceView.q.trim() ? ("（全表共 " + fmtNum(totalRows) + " 行）") : "") +
              " · 全部 " + cols.length + " 列");
      }

      clearNode(body);
      const searchInput = el("input", {
        type: "text",
        className: "path-input raw-rows-search-input",
        id: "raw-rows-search",
        value: rawSourceView.q,
        placeholder: "按关键字筛选原始行（回车）…",
        "aria-label": "筛选原表关键字"
      });
      const runSearch = () => { void loadRawSourceRows({ q: searchInput.value, offset: 0 }); };
      searchInput.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") { ev.preventDefault(); runSearch(); }
      });

      const jumpInput = el("input", {
        type: "number",
        className: "path-input raw-rows-jump-input",
        id: "raw-rows-jump",
        min: "1",
        placeholder: "行号",
        "aria-label": "跳转到指定行号"
      });
      const runJump = () => {
        const n = Number.parseInt(String(jumpInput.value || ""), 10);
        if (Number.isFinite(n) && n >= 1) void loadRawSourceRows({ rowId: n, q: "" });
      };
      jumpInput.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") { ev.preventDefault(); runJump(); }
      });

      const limitSel = el("select", {
        className: "compact-select",
        id: "raw-rows-limit",
        "aria-label": "每页行数",
        onChange: (ev) => {
          const lim = Number.parseInt(ev.target.value, 10) || 50;
          void loadRawSourceRows({ limit: lim, offset: 0 });
        }
      }, [
        el("option", { value: "50", textContent: "50 行/页" }),
        el("option", { value: "100", textContent: "100 行/页" })
      ]);
      limitSel.value = String(rawSourceView.limit);

      const hasPrev = rawSourceView.offset > 0;
      const hasNext = endRow < filteredRows;
      const toolbar = el("div", { className: "raw-source-toolbar" }, [
        el("div", { className: "raw-source-toolbar-group" }, [
          searchInput,
          el("button", { type: "button", className: "btn sm", id: "raw-rows-search-btn", textContent: "筛选", onClick: runSearch }),
          rawSourceView.q.trim()
            ? el("button", {
                type: "button",
                className: "btn sm",
                id: "raw-rows-clear-btn",
                textContent: "清除",
                onClick: () => { void loadRawSourceRows({ q: "", offset: 0 }); }
              })
            : null,
          jumpInput,
          el("button", { type: "button", className: "btn sm", id: "raw-rows-jump-btn", textContent: "跳行", onClick: runJump })
        ]),
        el("div", { className: "raw-source-toolbar-group" }, [
          state && Array.isArray(state.cases) && state.cases.length > 0
            ? el("button", {
                type: "button",
                className: "btn sm",
                id: "raw-rows-back-review-btn",
                textContent: "← 返回裁决",
                onClick: () => { switchTab("review"); }
              })
            : null,
          rawSourceView.highlightRowId !== null
            ? el("span", { className: "pill accent", textContent: "已定位第 #" + rawSourceView.highlightRowId + " 行" })
            : null,
          el("span", { className: "pill warn", textContent: "仅本机查看 · 原值未脱敏" }),
          limitSel,
          el("button", {
            type: "button",
            className: "btn sm",
            id: "raw-rows-prev-btn",
            disabled: !hasPrev || rawSourceView.loading,
            textContent: "上一页",
            onClick: () => { void loadRawSourceRows({ offset: Math.max(0, rawSourceView.offset - rawSourceView.limit) }); }
          }),
          el("button", {
            type: "button",
            className: "btn sm",
            id: "raw-rows-next-btn",
            disabled: !hasNext || rawSourceView.loading,
            textContent: "下一页",
            onClick: () => { void loadRawSourceRows({ offset: rawSourceView.offset + rawSourceView.limit }); }
          })
        ].filter(Boolean))
      ]);
      body.appendChild(toolbar);

      if (rawSourceView.error) {
        body.appendChild(el("div", { className: "launcher-err", role: "alert", textContent: rawSourceView.error }));
        return;
      }
      if (!cols.length || !rows.length) {
        body.appendChild(el("div", { className: "empty", textContent: rawSourceView.loading ? "读取中…" : "未匹配到符合条件的原始记录" }));
        return;
      }

      const thead = el("thead", {}, [
        el("tr", {}, [
          el("th", { textContent: "#" }),
          ...cols.map((col) => {
            const isExcl = exclSet.has(col);
            return el("th", {
              className: isExcl ? "preview-col-excluded" : "",
              textContent: isExcl ? col + " (敏感)" : col
            });
          })
        ])
      ]);
      const tbody = el("tbody", {}, rows.map((row, idx) => {
        const displayRowId = row._row_id !== undefined ? row._row_id : (rawSourceView.offset + idx + 1);
        const isHitTarget = rawSourceView.highlightRowId !== null && Number(displayRowId) === rawSourceView.highlightRowId;
        return el("tr", { className: isHitTarget ? "raw-row-highlight" : undefined }, [
          el("td", { textContent: String(displayRowId) }),
          ...cols.map((col) => {
            const isExcl = exclSet.has(col);
            const val = row[col];
            return el("td", {
              className: isExcl ? "preview-col-excluded" : "",
              textContent: val === null || val === undefined ? "NULL" : String(val)
            });
          })
        ]);
      }));
      body.appendChild(el("div", { className: "table-wrap" }, [el("table", { className: "mono-table" }, [thead, tbody])]));
      return;
    }

    if (!tp || (!Array.isArray(tp.rawRedactedRows) && !Array.isArray(tp.cleanPreviewRows))) {
      card.classList.remove("hidden");
      if (metaEl) metaEl.textContent = "当前表暂无抽样数据";
      clearNode(body);
      body.appendChild(el("div", { className: "empty", textContent: "暂无脱敏预览行" }));
      return;
    }
    card.classList.remove("hidden");

    const isClean = tablePreviewMode === "clean";
    const fullCols = isClean
      ? (Array.isArray(tp.cleanColumns) ? tp.cleanColumns : [])
      : (Array.isArray(tp.columns) ? tp.columns : []);
    const excludedSet = new Set(Array.isArray(tp.excludedColumns) ? tp.excludedColumns : []);
    const previewRows = (isClean ? tp.cleanPreviewRows : tp.rawRedactedRows) || [];
    const displayCols = fullCols.slice(0, 10);
    const truncatedCols = Math.max(0, fullCols.length - displayCols.length);

    if (metaEl) {
      metaEl.textContent = (isClean ? "洁净视图 " : "脱敏原表 ") +
        "前 " + previewRows.length + " 行 · " + fullCols.length + " 列" +
        (truncatedCols > 0 ? "（仅展示前 10 列，另 " + truncatedCols + " 列已折叠）" : "");
    }
    clearNode(body);
    if (!displayCols.length || !previewRows.length) {
      body.appendChild(el("div", { className: "empty", textContent: isClean ? "当前视图无洁净样本行" : "暂无脱敏预览行" }));
      return;
    }
    body.appendChild(buildSampleDataTable(previewRows, displayCols, excludedSet, isClean, 8));
  }

  function renderFilterCounts() {
    const cases = state && Array.isArray(state.cases) ? state.cases : [];
    const pending = cases.filter(isPendingCase).length;
    const resolved = cases.length - pending;
    const map = {
      all: "全部 (" + cases.length + ")",
      pending: "待裁决 (" + pending + ")",
      resolved: "已处理 (" + resolved + ")"
    };
    for (const [key, label] of Object.entries(map)) {
      const btn = document.getElementById("filter-btn-" + key);
      if (btn) {
        btn.textContent = label;
        btn.setAttribute("aria-selected", caseFilter === key ? "true" : "false");
      }
    }
    const rulesBtn = document.getElementById("toggle-rules-drawer");
    if (rulesBtn) {
      const activeRules = (state && Array.isArray(state.rules) ? state.rules : []).filter((r) => r.stage !== "archived").length;
      rulesBtn.textContent = "规则库 (" + activeRules + ")";
      rulesBtn.className = "btn" + (rulesDrawerOpen ? " active" : "");
    }
  }

  function renderQueue() {
    renderFilterCounts();
    const q = document.getElementById("case-queue");
    if (!q || !state) return;
    clearNode(q);
    const filtered = getFilteredCases();
    const yourCall = filtered.filter(isYourCallCase);
    const autoResolved = filtered.filter((c) => !isYourCallCase(c));
    const groups = [
      { label: "待人工裁决", urgent: true, items: yourCall },
      { label: "已处理（自动通过 / 已裁决）", urgent: false, items: autoResolved }
    ];
    let rendered = 0;
    const current = activeCase();
    for (const grp of groups) {
      if (!grp.items.length) continue;
      q.appendChild(el("div", { className: "queue-group" + (grp.urgent ? " urgent" : "") }, [
        el("span", { textContent: grp.label }),
        el("span", { className: "pill " + (grp.urgent ? "warn" : "neutral"), textContent: String(grp.items.length) })
      ]));
      for (const c of grp.items) {
        rendered += 1;
        const isOn = Boolean(current && c.caseId === current.caseId);
        const btn = el("button", {
          type: "button",
          className: "queue-item" + (isOn ? " active" : ""),
          "data-case-id": c.caseId,
          onClick: () => { selectCaseById(c.caseId); }
        }, [
          el("span", { className: "q-bar " + statusTone(c.status) }),
          el("span", { className: "q-text", textContent: c.title || c.findingId || c.caseId }),
          el("span", { className: "q-meta", textContent: typeof c.affectedCount === "number" ? fmtNum(c.affectedCount) + " 行" : (STATUS_LABELS[c.status] || c.status) })
        ]);
        q.appendChild(btn);
      }
    }
    if (!rendered) {
      q.appendChild(el("div", { className: "empty", textContent: caseFilter === "all" ? "暂无案卷" : "当前筛选下无案卷" }));
    }
  }

  function renderQualityBar(qb) {
    const track = el("div", { className: "qbar-track", role: "img", "aria-label": "列质量分布" });
    for (const [cls, pct] of [["qbar-valid", qb.validPct], ["qbar-anomaly", qb.anomalyPct], ["qbar-missing", qb.missingOrSentinelPct]]) {
      if (pct <= 0) continue;
      const seg = el("div", { className: cls });
      seg.style.width = pct.toFixed(1) + "%";
      track.appendChild(seg);
    }
    return el("div", { className: "qbar-wrap" }, [
      track,
      el("div", { className: "qbar-meta" }, [
        el("span", {}, [el("i", { className: "dot valid" }), "有效 " + qb.validPct.toFixed(1) + "%"]),
        el("span", {}, [el("i", { className: "dot anomaly" }), "异常 " + qb.anomalyPct.toFixed(1) + "%"]),
        el("span", {}, [el("i", { className: "dot missing" }), "缺失/伪空 " + qb.missingOrSentinelPct.toFixed(1) + "%"]),
        el("span", { textContent: "共 " + fmtNum(qb.totalRows) + " 行" })
      ])
    ]);
  }

  function renderRulePreview(draftObj) {
    const box = document.getElementById("rule-preview");
    if (!box) return;
    if (!draftObj || !draftObj.rule) {
      box.className = "rule-preview";
      clearNode(box);
      return;
    }
    box.className = "rule-preview show";
    clearNode(box);

    const rule = draftObj.rule;
    const bt = draftObj.backtest;
    const summary = bt ? bt.summary : rule.backtestSummary;
    const passed = summary ? (summary.passed || 0) : 0;
    const contradictions = summary ? (summary.contradictions || 0) : 0;

    const imp = bt && bt.currentTableImpact ? bt.currentTableImpact : null;
    const noCurrentEffect = Boolean(
      imp &&
      imp.beforeAffectedRows > 0 &&
      imp.afterAffectedRows === imp.beforeAffectedRows &&
      imp.eliminatedFalsePositiveRows === 0 &&
      imp.addedHitRows === 0 &&
      (!Array.isArray(imp.sampleDiffs) || imp.sampleDiffs.length === 0)
    );
    const stageNeedsPromote = rule.stage === "canary" && !(state && state.includeCanary);
    const badgeTone = contradictions > 0 ? "bad" : (noCurrentEffect || stageNeedsPromote) ? "warn" : "ok";
    const badgeText =
      rule.stage +
      (contradictions > 0
        ? " · 误伤 " + contradictions
        : stageNeedsPromote
          ? " · 待晋升生效"
          : noCurrentEffect
            ? " · 当前表 0 变化"
            : " · 0 误伤");

    box.appendChild(el("div", { className: "section-title rule-preview-title" }, [
      el("span", { textContent: "规则草案与回测 · " + rule.type }),
      el("span", { className: "pill " + badgeTone, textContent: badgeText })
    ]));

    const maxBar = Math.max(1, passed, contradictions);
    const passFill = el("i");
    passFill.style.width = (passed > 0 ? Math.max(8, Math.round((passed / maxBar) * 100)) : 0) + "%";
    const badFill = el("i");
    badFill.style.width = (contradictions > 0 ? Math.max(8, Math.round((contradictions / maxBar) * 100)) : 0) + "%";
    const backtestBars = el("div", { className: "bt-bars" }, [
      el("div", { className: "bt-bar-row" }, [
        el("span", { textContent: "历史回测通过" }),
        el("div", { className: "bt-track ok" }, [passFill]),
        el("span", { className: "bt-val ok", textContent: fmtNum(passed) + " 项" })
      ]),
      el("div", { className: "bt-bar-row" }, [
        el("span", { textContent: "历史矛盾误伤" }),
        el("div", { className: "bt-track bad" }, [badFill]),
        el("span", { className: "bt-val " + (contradictions > 0 ? "bad" : "ok"), textContent: contradictions === 0 ? "0 误伤" : fmtNum(contradictions) + " 项" })
      ])
    ]);

    if (imp) {
      box.appendChild(el("div", { className: "rule-metrics" }, [
        el("div", { className: "rm-card" }, [
          el("div", { className: "rm-k", textContent: "原命中行" }),
          el("div", { className: "rm-v", textContent: fmtNum(imp.beforeAffectedRows) })
        ]),
        el("div", { className: "rm-card" }, [
          el("div", { className: "rm-k", textContent: "回测后命中" }),
          el("div", { className: "rm-v", textContent: fmtNum(imp.afterAffectedRows) })
        ]),
        el("div", { className: "rm-card" }, [
          el("div", { className: "rm-k", textContent: "消除误报" }),
          el("div", {
            className: "rm-v " + (noCurrentEffect ? "warn" : "ok"),
            textContent: noCurrentEffect ? "0（当前表无变化）" : fmtNum(imp.eliminatedFalsePositiveRows)
          })
        ])
      ]));
    }

    const detailBody = el("div", { className: "rule-preview-detail-body" }, [backtestBars]);
    if (imp && Array.isArray(imp.sampleDiffs) && imp.sampleDiffs.length) {
        const diffBox = el("div", { className: "diff-box" });
        const grouped = new Map();
        for (const d of imp.sampleDiffs.slice(0, 8)) {
          const parts = [];
          if (d.rowId !== undefined && d.rowId !== null) parts.push("#" + String(d.rowId));
          if (d.column) {
            const valPart = d.beforeValue !== undefined ? "=" + String(d.beforeValue) : "";
            parts.push(String(d.column) + valPart);
          }
          const prefix = parts.length ? parts.join(" · ") + " · " : "";
          const line = prefix + "[" + d.change + "] " + d.detail;
          grouped.set(line, (grouped.get(line) || 0) + 1);
        }
        let shown = 0;
        for (const [line, count] of grouped.entries()) {
          if (shown >= 5) break;
          diffBox.appendChild(el("div", { textContent: count > 1 ? line + " (×" + count + ")" : line }));
          shown += 1;
        }
        detailBody.appendChild(diffBox);
    }

    detailBody.appendChild(el("pre", { className: "code-pre", textContent: JSON.stringify(rule, null, 2) }));
    box.appendChild(el("details", { className: "rule-preview-details" }, [
      el("summary", {
        textContent: "回测证据与规则 JSON · " + fmtNum(passed) + " 项通过 / " +
          (contradictions === 0 ? "0 误伤" : fmtNum(contradictions) + " 项误伤")
      }),
      detailBody
    ]));

    const row = el("div", { className: "rule-actions" });
    if (rule.stage === "draft") {
      row.appendChild(el("button", {
        type: "button",
        className: "btn primary",
        textContent: "执行回测",
        onClick: () => { void runRuleBacktest(rule.id); }
      }));
    }
    if (rule.stage === "backtested") {
      row.appendChild(el("button", {
        type: "button",
        className: contradictions > 0 ? "btn warn" : "btn primary",
        textContent: contradictions > 0 ? "强制入库灰度 (canary)" : "入库灰度 (canary)",
        onClick: () => { void commitRule(rule.id, "canary", contradictions > 0); }
      }));
    }
    if (rule.stage === "canary") {
      row.appendChild(el("button", {
        type: "button",
        className: "btn primary",
        textContent: "晋升强制 (enforced)",
        onClick: () => { void commitRule(rule.id, "enforced", false); }
      }));
    }
    if (rule.stage !== "archived") {
      row.appendChild(el("button", {
        type: "button",
        className: "btn bad",
        "data-action": "archive-rule",
        textContent: "归档规则",
        onClick: () => { void archiveRule(rule.id); }
      }));
    }
    box.appendChild(row);
  }

  function renderRulesDrawer() {
    const drawer = document.getElementById("rules-drawer");
    const list = document.getElementById("rules-drawer-list");
    if (!drawer || !list) return;
    if (!rulesDrawerOpen) {
      drawer.classList.add("hidden");
      return;
    }
    drawer.classList.remove("hidden");
    clearNode(list);
    const rules = state && Array.isArray(state.rules) ? state.rules : [];
    if (!rules.length) {
      list.appendChild(el("div", { className: "empty", textContent: "尚无已提炼规则，可在驳回案卷时生成规则草案" }));
      return;
    }
    for (const r of rules) {
      const tone = r.stage === "enforced" ? "ok" : r.stage === "canary" ? "warn" : r.stage === "archived" ? "neutral" : "accent";
      const actions = [];
      if (r.stage === "draft") {
        actions.push(el("button", {
          type: "button",
          className: "btn sm",
          textContent: "回测",
          onClick: () => { void runRuleBacktest(r.id); }
        }));
      }
      if (r.stage === "backtested") {
        actions.push(el("button", {
          type: "button",
          className: "btn sm primary",
          textContent: "入库灰度",
          onClick: () => { void commitRule(r.id, "canary", false, r.sourceCaseId); }
        }));
      }
      if (r.stage === "canary") {
        actions.push(el("button", {
          type: "button",
          className: "btn sm primary",
          textContent: "晋升强制",
          onClick: () => { void commitRule(r.id, "enforced", false, r.sourceCaseId); }
        }));
      }
      if (r.stage !== "archived") {
        actions.push(el("button", {
          type: "button",
          className: "btn sm bad",
          "data-action": "archive-rule",
          textContent: "归档",
          onClick: () => { void archiveRule(r.id); }
        }));
      }
      list.appendChild(el("div", { className: "rule-row" }, [
        el("div", { className: "rule-row-info" }, [
          el("span", { className: "pill " + tone, textContent: r.stage }),
          el("strong", { textContent: r.type }),
          r.column ? el("code", { className: "mono-tag", textContent: r.column }) : null,
          el("code", { className: "mono-tag", textContent: r.id }),
          r.rationale ? el("span", { className: "muted", textContent: String(r.rationale).slice(0, 60) }) : null
        ]),
        el("div", { className: "rule-row-actions" }, actions)
      ]));
    }
  }

  function formatEvidenceTier(tier) {
    if (tier === "deterministic") return { label: "确定性探针", tone: "ok" };
    if (tier === "reference_kb") return { label: "参考库对照", tone: "accent" };
    if (tier === "single_agent") return { label: "单 Agent 语义", tone: "warn" };
    return null;
  }

  function describeRepairOpDetail(op) {
    const params = op && typeof op.params === "object" && op.params ? op.params : {};
    if (op.op === "DropRedundantColumns") {
      const cols = Array.isArray(params.columns) ? params.columns : [];
      return {
        title: "剔除冗余列",
        effect: "在洁净视图 clean_verified_view 中物理剥离 " + (cols.length ? cols.join("、") : "冗余列") + "（原始表 raw_immutable_snapshot 完整保留，总行数不变）。",
        tags: [
          cols.length ? "目标列: " + cols.join(", ") : null,
          params.reason ? "依据: " + String(params.reason) : null
        ].filter(Boolean),
        previewPairs: []
      };
    }
    if (op.op === "NormalizeColumnFormat") {
      return {
        title: "标准格式归一",
        effect: "对列 " + (params.column || "目标列") + " 按确定性规则「" + (params.rule || "标准归一") + "」执行原位清洗并同步校验行守恒（不猜测业务真值，总行数不变）。",
        tags: [
          params.column ? "目标列: " + String(params.column) : null,
          params.rule ? "规则: " + String(params.rule) : null,
          Array.isArray(params.sentinelValues) && params.sentinelValues.length
            ? "占位词: " + params.sentinelValues.slice(0, 6).join("、")
            : null
        ].filter(Boolean),
        previewPairs: []
      };
    }
    if (op.op === "MapDictionaryValue") {
      const pairs = Array.isArray(params.mappingPreview) ? params.mappingPreview : [];
      return {
        title: "标准字典映射",
        effect: "对列 " + (params.column || "目标列") + " 应用已确认字典映射（" + String(params.mappingSize || pairs.length || 0) + " 项），未命中记录保留原值。",
        tags: [
          params.column ? "目标列: " + String(params.column) : null,
          params.mappingSize !== undefined ? "映射条目: " + String(params.mappingSize) + " 项" : null
        ].filter(Boolean),
        previewPairs: pairs
      };
    }
    if (op.op === "DeduplicateExactRows") {
      const cols = Array.isArray(params.columns) ? params.columns : [];
      return {
        title: "全业务列精确去重",
        effect: "仅当所有业务列（" + String(cols.length) + " 列）完全一致时合并冗余副本，保留首条并将剔除条数记入 deduplicated（确保 clean + quarantined + deduplicated = raw）。",
        tags: [cols.length ? "比对范围: " + String(cols.length) + " 个业务列" : null].filter(Boolean),
        previewPairs: []
      };
    }
    if (op.op === "QuarantineRows") {
      return {
        title: "隔离冲突 / 存疑行",
        effect: "将命中的存疑或跨行冲突记录从 clean_verified_view 移出并物理转存至 quarantine_conflicts 隔离表，禁止自动覆盖业务真值（raw_immutable_snapshot 保持只读）。",
        tags: [
          params.conflictKind ? "冲突类型: " + String(params.conflictKind) : null,
          params.selectorSummary ? "定位方式: " + String(params.selectorSummary) : (params.selectorType ? "定位方式: " + String(params.selectorType) : null),
          params.reason ? "说明: " + String(params.reason) : null
        ].filter(Boolean),
        previewPairs: []
      };
    }
    return {
      title: String(op.op || "封闭算子"),
      effect: String(op.summary || "按受控封闭算子执行数据治理解算。"),
      tags: [],
      previewPairs: []
    };
  }

  function formatCaseDiffCell(val, fallbackNull) {
    if (val === null || val === undefined) return fallbackNull || "NULL";
    const s = String(val);
    if (s === "[QUARANTINED]") return "移入隔离表";
    if (s === "[DROPPED]") return "从净表移除";
    if (s === "[DEDUPLICATED]") return "合并精确重复";
    if (s === "[REDUNDANT_COLUMN]") return "全空/冗余列";
    if (s === "duplicate_row") return "整行重复";
    return s;
  }

  function hasChineseText(str) {
    return typeof str === "string" && /[\\u4e00-\\u9fff]/.test(str);
  }

  function buildVerdictOneLiner(c, opsList, targetCols, rootCauseText) {
    const colLabel = targetCols.length ? targetCols.slice(0, 3).join("、") : "相关字段";
    const cleanRoot = String(rootCauseText || "").replace(/\\s+/g, " ").trim();
    if (hasChineseText(cleanRoot) && cleanRoot.length <= 72 && !/[a-zA-Z]{6,}\\s+[a-zA-Z]{4,}/.test(cleanRoot)) {
      return cleanRoot;
    }
    const firstOp = opsList && opsList[0] ? opsList[0] : null;
    if (c.canApprove === false || (firstOp && firstOp.op === "QuarantineRows")) {
      return "「" + colLabel + "」存在跨行/业务规则冲突，建议移入隔离表待核（原表只读）";
    }
    if (firstOp && firstOp.summary) {
      return "拟对「" + colLabel + "」执行：" + String(firstOp.summary);
    }
    if (cleanRoot) {
      return cleanRoot.length > 78 ? (cleanRoot.slice(0, 77) + "…") : cleanRoot;
    }
    return "请核对下方样本后选择批准、隔离或驳回";
  }

  function renderSampleDataCell(val, highlightClass) {
    const text = val === null || val === undefined ? "NULL" : String(val);
    const isLong = !highlightClass && text.length > 22;
    const cls = [highlightClass || "", isLong ? "cell-clip" : ""].filter(Boolean).join(" ");
    return el("td", {
      className: cls || undefined,
      title: isLong ? text : undefined,
      textContent: text
    });
  }

  function resolveFirstJumpRowId(trialDiffs, conflictSamples) {
    for (const d of (Array.isArray(trialDiffs) ? trialDiffs : [])) {
      const n = parsePositiveRowId(d && d.rawRowId !== undefined ? d.rawRowId : (d ? d.rowId : null));
      if (n !== null) return n;
    }
    for (const row of (Array.isArray(conflictSamples) ? conflictSamples : [])) {
      const n = parsePositiveRowId(row ? row._row_id : null);
      if (n !== null) return n;
    }
    return null;
  }

  function conflictComparison(c, rows) {
    if (!String(c.findingId || "").startsWith("nonai-dup-pk-")) return null;
    const keys = Array.isArray(c.columns) ? c.columns.filter(Boolean) : [];
    if (!keys.length) return null;
    const masked = (value) => value !== null && value !== undefined &&
      (/^\\[[^\\]]+\\]$|^<[^>]+>$/.test(String(value)) || /[*＊•●]{2}/.test(String(value)));
    const keyFor = (row) => {
      const values = keys.map((key) => row && row[key]);
      if (values.some((v) => v === undefined || v === null || String(v).trim() === "" || masked(v))) return null;
      return JSON.stringify(values.map(String));
    };
    const groups = new Map();
    for (const row of rows) {
      const key = keyFor(row);
      if (key === null) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    const byKey = new Map();
    const all = new Set();
    for (const [key, group] of groups) {
      if (group.length < 2) continue;
      const changed = new Set();
      for (const col of Object.keys(group[0])) {
        if (col === "_row_id" || keys.includes(col) || group.some((row) => !(col in row) || masked(row[col]))) continue;
        if (new Set(group.map((row) => row[col] == null ? null : String(row[col]))).size > 1) {
          changed.add(col);
          all.add(col);
        }
      }
      byKey.set(key, changed);
    }
    return { all, forRow: (row) => byKey.get(keyFor(row)) || new Set() };
  }

  function renderNormalComparisonTable(c, normalSamples, maxRows) {
    if (!Array.isArray(normalSamples) || normalSamples.length === 0) return null;
    const focusCols = Array.isArray(c.columns) ? c.columns.filter(Boolean) : [];
    const conflictDiffList = Array.isArray(c.conflictDiffColumns) ? c.conflictDiffColumns.filter(Boolean) : [];
    const caseRows = Array.isArray(c.trialDiffs) ? c.trialDiffs.map((d) => d && d.rowCells).filter(Boolean) : [];
    const comparison = conflictComparison(c, caseRows.length ? caseRows : (c.conflictSamples || []));
    const highlightSet = comparison ? comparison.all : new Set(focusCols.length > 0 ? focusCols : conflictDiffList);
    const cols = selectFocusedCaseColumns(normalSamples[0], focusCols, [...highlightSet, ...conflictDiffList], 5, false);
    const thead = el("thead", {}, [
      el("tr", {}, [
        el("th", { textContent: "行标识" }),
        ...cols.map((k) => el("th", {
          className: highlightSet.has(k) ? "cell-normal-ok" : "",
          textContent: k
        }))
      ])
    ]);
    const tbody = el("tbody", {}, normalSamples.slice(0, maxRows).map((row) =>
      el("tr", {}, [
        renderRowJumpCell(row._row_id, parsePositiveRowId(row._row_id)),
        ...cols.map((k) => renderSampleDataCell(row[k], highlightSet.has(k) ? "cell-normal-ok" : ""))
      ])
    ));
    return {
      shownCount: Math.min(maxRows, normalSamples.length),
      totalCount: normalSamples.length,
      tableWrap: el("div", { className: "table-wrap" }, [el("table", { className: "mono-table" }, [thead, tbody])])
    };
  }

  function renderStructuredCaseSampleTable(c, trialDiffs, conflictSamples, maxRows) {
    const structuredDiffs = trialDiffs.filter((d) => d && d.rowCells && typeof d.rowCells === "object" && Object.keys(d.rowCells).length > 0);
    const conflictDiffList = Array.isArray(c.conflictDiffColumns) ? c.conflictDiffColumns.filter(Boolean) : [];
    const focusCols = Array.isArray(c.columns) ? c.columns.filter(Boolean) : [];
    const rowsForComparison = structuredDiffs.length ? structuredDiffs.map((d) => d.rowCells) : conflictSamples;
    const comparison = conflictComparison(c, rowsForComparison);
    const highlightSet = comparison ? comparison.all : new Set(focusCols.length > 0 ? focusCols : conflictDiffList);

    if (structuredDiffs.length > 0) {
      const sampleCols = selectFocusedCaseColumns(structuredDiffs[0].rowCells, focusCols, [...highlightSet, ...conflictDiffList], 4, false);
      const thead = el("thead", {}, [
        el("tr", {}, [
          el("th", { textContent: "行标识" }),
          ...sampleCols.map((k) => el("th", {
            className: highlightSet.has(k) ? "cell-conflict-diff" : "",
            textContent: k
          })),
          el("th", { textContent: "拟处理" })
        ])
      ]);
      const tbody = el("tbody", {}, structuredDiffs.slice(0, maxRows).map((d) => {
        const rawRowNum = parsePositiveRowId(d.rawRowId !== undefined ? d.rawRowId : d.rowId);
        return el("tr", {}, [
          renderRowJumpCell(d.rowId, rawRowNum),
          ...sampleCols.map((k) => renderSampleDataCell(d.rowCells[k], (comparison ? comparison.forRow(d.rowCells) : highlightSet).has(k) ? "cell-conflict-diff" : "")),
          el("td", { className: "diff-ins", textContent: formatCaseDiffCell(d.after, "移入隔离表") })
        ]);
      }));
      return {
        kind: "structured",
        shownCount: Math.min(maxRows, structuredDiffs.length),
        totalCount: trialDiffs.length,
        tableWrap: el("div", { className: "table-wrap" }, [el("table", { className: "mono-table" }, [thead, tbody])])
      };
    }

    if (trialDiffs.length > 0) {
      const thead = el("thead", {}, [
        el("tr", {}, [
          el("th", { textContent: "行标识" }),
          el("th", { textContent: "列" }),
          el("th", { textContent: "原值 / 样本" }),
          el("th", { textContent: "修正后 / 拟处置" })
        ])
      ]);
      const tbody = el("tbody", {}, trialDiffs.slice(0, maxRows).map((d) => {
        const rawRowNum = parsePositiveRowId(d.rawRowId !== undefined ? d.rawRowId : d.rowId);
        return el("tr", {}, [
          renderRowJumpCell(d.rowId, rawRowNum),
          el("td", { textContent: d.column ? String(d.column) : "—" }),
          el("td", { className: "diff-del wrap-cell", textContent: formatCaseDiffCell(d.before, "NULL") }),
          el("td", { className: "diff-ins wrap-cell", textContent: formatCaseDiffCell(d.after, "NULL") })
        ]);
      }));
      return {
        kind: "diff",
        shownCount: Math.min(maxRows, trialDiffs.length),
        totalCount: trialDiffs.length,
        tableWrap: el("div", { className: "table-wrap" }, [el("table", { className: "mono-table" }, [thead, tbody])])
      };
    }

    if (conflictSamples.length > 0) {
      const focusList = [
        ...focusCols,
        ...(c.columnSummary && c.columnSummary.column ? [c.columnSummary.column] : []),
        ...highlightSet,
        ...conflictDiffList
      ];
      const cols = selectFocusedCaseColumns(conflictSamples[0], focusList, conflictDiffList, 6, true);
      const thead = el("thead", {}, [el("tr", {}, cols.map((k) => el("th", {
        className: highlightSet.has(k) ? "cell-conflict-diff" : "",
        textContent: k === "_row_id" ? "行标识" : k
      })))]);
      const tbody = el("tbody", {}, conflictSamples.slice(0, maxRows).map((row) =>
        el("tr", {}, cols.map((k) => (
          k === "_row_id"
            ? renderRowJumpCell(row._row_id, parsePositiveRowId(row._row_id))
            : renderSampleDataCell(row[k], (comparison ? comparison.forRow(row) : highlightSet).has(k) ? "cell-conflict-diff" : "")
        )))
      ));
      return {
        kind: "conflict",
        shownCount: Math.min(maxRows, conflictSamples.length),
        totalCount: conflictSamples.length,
        tableWrap: el("div", { className: "table-wrap" }, [el("table", { className: "mono-table" }, [thead, tbody])])
      };
    }
    return null;
  }

  function renderDetail() {
    const pane = document.getElementById("detail-panel");
    if (!pane) return;
    clearNode(pane);
    const summaryCase = activeCase();
    if (!summaryCase) {
      const emptyMsg = caseFilter !== "all" ? "当前筛选下无可裁决案卷" : "选择左侧案卷查看数据";
      pane.appendChild(el("div", { className: "empty", style: "padding:16px", textContent: emptyMsg }));
      return;
    }

    const rawDetail = revealRawEvidence ? rawEvidenceCache.get(summaryCase.caseId) : null;
    const detail = rawDetail || evidenceCache.get(summaryCase.caseId);
    const isRawShown = Boolean(revealRawEvidence && rawDetail && rawDetail.rawUnmasked);
    const c = detail ? { ...summaryCase, ...detail } : summaryCase;
    const canDecide = c.status === "AWAITING_HUMAN";
    const allowReject = canRejectCase(c);
    const tierMeta = formatEvidenceTier(c.evidenceTier);

    const totalRaw = state && state.conservation && typeof state.conservation.raw === "number" ? state.conservation.raw : 0;
    const pctText = typeof c.affectedCount === "number" && totalRaw > 0
      ? " (" + ((c.affectedCount / totalRaw) * 100).toFixed(1) + "%)"
      : "";
    const targetCols = Array.isArray(c.columns) ? c.columns.filter(Boolean) : [];
    const trialDiffs = Array.isArray(c.trialDiffs) ? c.trialDiffs : [];
    const conflictSamples = Array.isArray(c.conflictSamples) ? c.conflictSamples : [];
    const normalSamples = Array.isArray(c.normalSamples) ? c.normalSamples : [];
    const opsList = Array.isArray(c.recommendedOps) ? c.recommendedOps : [];
    const privacyReviewHints =
      c.uiHints && c.uiHints.privacyReview && typeof c.uiHints.privacyReview === "object"
        ? c.uiHints.privacyReview
        : null;
    const isPrivacyReview = Boolean(privacyReviewHints);
    const privacyReviewColumn =
      privacyReviewHints && typeof privacyReviewHints.column === "string"
        ? privacyReviewHints.column
        : (targetCols[0] || "");
    const hintedPrivacySamples =
      privacyReviewHints && Array.isArray(privacyReviewHints.sampleValues)
        ? privacyReviewHints.sampleValues.filter((value) => typeof value === "string" && value.trim())
        : [];
    const effectiveConflictSamples =
      conflictSamples.length > 0 || !privacyReviewColumn || hintedPrivacySamples.length === 0
        ? conflictSamples
        : hintedPrivacySamples.slice(0, 5).map((value) => ({ [privacyReviewColumn]: value }));
    const effectiveTrialDiffs = isPrivacyReview ? [] : trialDiffs;
    const firstJumpRowId = resolveFirstJumpRowId(effectiveTrialDiffs, effectiveConflictSamples);
    const diffTabCount = effectiveTrialDiffs.length + effectiveConflictSamples.length;

    const rootCauseText = c.rootCause
      ? String(c.rootCause)
      : "命中 " + (typeof c.affectedCount === "number" ? fmtNum(c.affectedCount) + " 行" : "异常模式") + "。";
    const suggestionText = c.suggestion
      ? String(c.suggestion)
      : (c.canApprove === false
          ? "存在业务真值歧义，禁止自动覆盖，建议「隔离」待核或「驳回」沉淀规则。"
          : "请核对样本后选择「批准」、「隔离」或「驳回」。");

    const stage2Items = [];
    stage2Items.push(el("div", { className: "kv-card" }, [
      el("div", { className: "kv-k", textContent: "问题诊断与建议" }),
      el("div", { className: "kv-v", textContent: rootCauseText }),
      suggestionText !== rootCauseText ? el("div", { className: "muted", textContent: "建议：" + suggestionText }) : null,
      el("div", { className: "detail-sub" }, [
        el("code", { className: "mono-tag", textContent: c.caseId }),
        tierMeta ? el("span", { className: "pill " + tierMeta.tone, textContent: tierMeta.label }) : null
      ].filter(Boolean))
    ].filter(Boolean)));

    if (opsList.length > 0) {
      const listEl = el("div", { className: "op-detail-list" });
      for (const op of opsList) {
        const desc = describeRepairOpDetail(op);
        const paramTags = desc.tags.slice(0, 3).map((t) => el("code", { className: "mono-tag", textContent: t }));
        for (const pair of desc.previewPairs.slice(0, 3)) {
          paramTags.push(el("span", { className: "pill neutral", textContent: String(pair.from) + " -> " + String(pair.to) }));
        }
        listEl.appendChild(el("div", { className: "op-detail-item" }, [
          el("div", { className: "op-detail-head" }, [
            el("span", { className: "op-detail-title", textContent: desc.title }),
            el("code", { className: "mono-tag", textContent: String(op.op || "") })
          ]),
          paramTags.length > 0 ? el("div", { className: "op-param-row" }, paramTags) : null
        ]));
      }
      stage2Items.push(el("div", {}, [
        el("div", { className: "kv-k", textContent: "执行动作明细 (" + opsList.length + " 项)" }),
        listEl
      ]));
    }
    if (c.selectorSql) {
      stage2Items.push(el("div", {}, [
        el("div", {
          className: "kv-k",
          textContent: isPrivacyReview
            ? "受影响行定位 SQL（整列规则，匹配全部 " + fmtNum(c.affectedCount || 0) + " 行）"
            : "定位 SQL"
        }),
        el("pre", { className: "code-pre", textContent: String(c.selectorSql) }),
        isPrivacyReview
          ? el("div", { className: "muted", textContent: "这条 SQL 只返回行主键，用来标出受影响的整行；它不是掩码处理 SQL。" })
          : null
      ]));
    }
    if (Array.isArray(c.counterExampleRows) && c.counterExampleRows.length) {
      const ceCols = Object.keys(c.counterExampleRows[0] || {}).slice(0, 6);
      if (ceCols.length) {
        const ceHead = el("thead", {}, [el("tr", {}, ceCols.map((k) => el("th", { textContent: k })))]);
        const ceBody = el("tbody", {}, c.counterExampleRows.slice(0, 5).map((row) =>
          el("tr", {}, ceCols.map((k) => el("td", { textContent: row[k] === null || row[k] === undefined ? "NULL" : String(row[k]) })))
        ));
        stage2Items.push(el("div", {}, [
          el("div", { className: "kv-k", textContent: "反例样本" }),
          el("div", { className: "table-wrap" }, [el("table", { className: "mono-table" }, [ceHead, ceBody])])
        ]));
      }
    }
    if (c.baselineDelta && typeof c.baselineDelta === "object") {
      stage2Items.push(el("div", { className: "kv-card" }, [
        el("div", { className: "kv-k", textContent: "基线对照偏差" }),
        el("div", { className: "kv-v", textContent: JSON.stringify(c.baselineDelta) })
      ]));
    }
    if (Array.isArray(c.runbookExcerpts) && c.runbookExcerpts.length) {
      const rbWrap = el("div", { className: "section" }, [
        el("div", { className: "kv-k", textContent: "参考手册摘录" })
      ]);
      for (const rb of c.runbookExcerpts.slice(0, 3)) {
        rbWrap.appendChild(el("div", { className: "runbook-card" }, [
          el("div", { className: "runbook-ref", textContent: rb.file + ":" + rb.line }),
          el("p", { className: "runbook-text", textContent: rb.text })
        ]));
      }
      stage2Items.push(rbWrap);
    }

    const effectivePane = detailPane;

    // Zone 1: Compact title + secondary sub-tabs
    const subnavButtons = [
      el("button", {
        type: "button",
        className: "seg-btn",
        id: "detail-subtab-plan",
        role: "tab",
        "aria-selected": effectivePane === "plan" ? "true" : "false",
        onClick: () => { switchDetailPane("plan"); }
      }, [isPrivacyReview ? "本案说明" : "样本与裁决"]),
      el("button", {
        type: "button",
        className: "seg-btn",
        id: "detail-subtab-diff",
        role: "tab",
        "aria-selected": effectivePane === "diff" ? "true" : "false",
        onClick: () => { switchDetailPane("diff"); }
      }, ["全部样本", el("span", { className: "tab-count", textContent: String(diffTabCount) })]),
      el("button", {
        type: "button",
        className: "seg-btn",
        id: "detail-subtab-evidence",
        role: "tab",
        "aria-selected": effectivePane === "evidence" ? "true" : "false",
        onClick: () => { switchDetailPane("evidence"); }
      }, ["详情与 SQL", el("span", { className: "tab-count", textContent: String(stage2Items.length) })])
    ];

    const topSection = el("div", { className: "detail-top" }, [
      el("div", { className: "detail-head-row" }, [
        el("h1", { className: "detail-title", textContent: c.title || c.findingId || c.caseId, title: c.title || c.findingId || c.caseId }),
        el("div", { className: "detail-head-badges" }, [
          typeof c.affectedCount === "number"
            ? el("span", { className: "pill neutral", textContent: fmtNum(c.affectedCount) + " 行" + pctText })
            : null,
          el("span", { className: "pill " + statusTone(c.status), textContent: STATUS_LABELS[c.status] || c.status })
        ].filter(Boolean))
      ]),
      el("div", { className: "detail-nav-row" }, [
        el("div", { className: "segmented", id: "detail-subnav", role: "tablist", "aria-label": "案卷证据二级视图" }, subnavButtons),
        targetCols.length > 0
          ? el("div", { className: "detail-sub" }, targetCols.slice(0, 3).map((col) => el("code", { className: "mono-tag", textContent: col })))
          : null
      ].filter(Boolean))
    ]);
    pane.appendChild(topSection);

    // Zone 2: Bounded body (Data-First Primary Tab + Full Diff Tab + Details Tab)
    const bodyContainer = el("div", { className: "detail-body", id: "detail-body" });
    const planPane = el("div", { className: "detail-subpane", id: "detail-pane-plan", role: "tabpanel" });

    const appImp = (c.conservationImpact && c.conservationImpact.approve) || {};
    const quarImp = (c.conservationImpact && c.conservationImpact.quarantine) || {};
    const appClean = appImp.cleanDelta || 0;
    const appQuar = appImp.quarantinedDelta || 0;
    const appDedup = appImp.deduplicatedDelta || 0;
    const qQuar = quarImp.quarantinedDelta || 0;
    const qClean = quarImp.cleanDelta || 0;
    const approveAllowed = c.canApprove !== false;

    const firstOpDesc = opsList.length > 0 ? describeRepairOpDetail(opsList[0]) : null;
    const privacyColumnLabel = privacyReviewColumn || "该列";
    const verdictOneLiner = isPrivacyReview
      ? "源表已把「" + privacyColumnLabel + "」整列写成掩码；请决定交付时保留还是删除。"
      : buildVerdictOneLiner(c, opsList, targetCols, rootCauseText);
    const approveEffectText = !approveAllowed
      ? "不可自动改写"
      : ("净表 " + (appClean >= 0 ? "+" : "") + fmtNum(appClean) +
         (appQuar > 0 ? (" · 隔离 +" + fmtNum(appQuar)) : "") +
         (appDedup > 0 ? (" · 去重 +" + fmtNum(appDedup)) : ""));

    const verdictStrip = el("section", { className: "verdict-strip", id: "case-adjudication-plan" }, [
      el("div", { className: "verdict-main-row" }, [
        el("div", { className: "verdict-summary-wrap" }, [
          el("span", {
            className: "pill " + (isPrivacyReview || (!approveAllowed && c.canQuarantine !== false) ? "warn" : "ok"),
            textContent: isPrivacyReview
              ? "需人工确认"
              : (!approveAllowed && c.canQuarantine !== false ? "建议隔离" : (firstOpDesc ? firstOpDesc.title : "可自动修正"))
          }),
          el("span", {
            className: "verdict-summary-text" + (isPrivacyReview ? " is-multiline" : ""),
            textContent: verdictOneLiner,
            title: rootCauseText
          })
        ]),
        el("button", {
          type: "button",
          className: "btn sm",
          id: "detail-open-evidence-btn",
          textContent: "详情与依据",
          onClick: () => { switchDetailPane("evidence"); }
        })
      ]),
      el("div", { className: "verdict-impact-row", id: "case-conservation-impact" }, [
        isPrivacyReview
          ? el("span", { textContent: "保留掩码列：交付视图继续包含「" + privacyColumnLabel + "」" })
          : el("span", { textContent: "批准：" + approveEffectText }),
        isPrivacyReview
          ? el("span", { textContent: "删除该列：交付视图不含「" + privacyColumnLabel + "」，源表仍只读保留" })
          : el("span", { textContent: "隔离：移出 " + fmtNum(qQuar) + " 行（净表 " + fmtNum(qClean) + "）" }),
        allowReject ? el("span", { textContent: "驳回：保留原值并提炼规则" }) : null
      ].filter(Boolean))
    ]);
    planPane.appendChild(verdictStrip);

    if (isPrivacyReview) {
      const distinctNonEmpty = Number(privacyReviewHints.distinctNonEmpty || 0);
      const weakMaskCount = Number(privacyReviewHints.weakMaskCount || 0);
      const rawKind = typeof privacyReviewHints.kind === "string" ? privacyReviewHints.kind : "";
      const kindLabel =
        rawKind === "PHONE" ? "电话"
          : rawKind === "NAME" ? "姓名"
            : rawKind === "ID_CARD" ? "身份证号"
              : rawKind === "BANK_CARD" ? "银行卡号"
                : rawKind === "EMAIL" ? "邮箱"
                  : rawKind === "ADDRESS" ? "地址"
                    : rawKind === "ACCOUNT" ? "账号"
                      : "个人敏感信息";
      const recommendation = weakMaskCount > 0
        ? "检测到 " + fmtNum(weakMaskCount) + " 个弱掩码。除非业务方能确认用途，否则建议删除该列。"
        : "未发现弱掩码。当下游确实需要该字段，且业务方确认掩码合规时，可以保留；不确定就删除。";
      planPane.appendChild(el("section", {
        className: "kv-card privacy-review-card",
        id: "privacy-review-card",
      }, [
        el("div", { className: "privacy-review-intro" }, [
          el("span", { className: "pill warn", textContent: "为什么出现" }),
          el("div", { className: "privacy-review-intro-copy" }, [
            el("div", {
              className: "privacy-review-lead",
              textContent: "源表已有掩码，但掩码不等于一定可以直接外发"
            }),
            el("div", {
              className: "privacy-review-copy",
              textContent: "「" + privacyColumnLabel + "」列名属于" + kindLabel +
                "类敏感信息。系统无法仅凭星号证明这些值已经不可识别，所以把最终取舍交给你。"
            })
          ])
        ]),
        el("div", { className: "privacy-review-stats" }, [
          el("div", { className: "privacy-review-stat" }, [
            el("strong", { textContent: fmtNum(c.affectedCount || 0) }),
            el("span", { textContent: "整列检查行数" })
          ]),
          el("div", { className: "privacy-review-stat" }, [
            el("strong", { textContent: fmtNum(distinctNonEmpty) }),
            el("span", { textContent: "不同掩码值" })
          ]),
          el("div", { className: "privacy-review-stat" }, [
            el("strong", { textContent: fmtNum(weakMaskCount) }),
            el("span", { textContent: "弱掩码" })
          ])
        ]),
        el("div", { className: "privacy-review-steps" }, [
          el("div", { className: "privacy-review-step" }, [
            el("strong", { textContent: "系统发现了什么" }),
            el("span", { textContent: "该列所有非空值都已经带星号，本次没有发现明文电话。" })
          ]),
          el("div", { className: "privacy-review-step" }, [
            el("strong", { textContent: "为什么还要你决定" }),
            el("span", { textContent: "最终交付是否允许携带这组掩码值，取决于业务用途和你的外发要求。" })
          ]),
          el("div", { className: "privacy-review-step" }, [
            el("strong", { textContent: "你选择后会发生什么" }),
            el("span", { textContent: "保留会进入洁净视图；删除只会从交付视图移除该列，不改原表。" })
          ])
        ]),
        hintedPrivacySamples.length > 0
          ? el("div", { className: "privacy-review-example" }, [
              el("span", { textContent: "源表示例" }),
              ...hintedPrivacySamples.slice(0, 3).map((value) =>
                el("code", { textContent: String(value) }))
            ])
          : el("div", {
              className: "privacy-review-copy",
              textContent: "当前案卷未携带可预览的掩码值；可点「到原表核对」，不影响下面的裁决。"
            }),
        el("div", { className: "privacy-review-choice" }, [
          el("span", { textContent: "A · 保留掩码列" }),
          el("span", { textContent: "Q · 删除该列（默认安全动作）" })
        ]),
        el("div", { className: "privacy-review-copy", textContent: recommendation })
      ]));
    }

    const quickSample = renderStructuredCaseSampleTable(c, effectiveTrialDiffs, effectiveConflictSamples, 12);
    const quickNormal = renderNormalComparisonTable(c, normalSamples, 4);
    const normalMode = Boolean(quickNormal && showNormalContrast);
    if (normalMode) pane.classList.add("normal-compare-mode");
    else pane.classList.remove("normal-compare-mode");
    const makeEyeIconSvg = (isOn) => svgEl("svg", {
      viewBox: "0 0 24 24",
      width: "14",
      height: "14",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true"
    }, [
      svgEl("path", { d: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" }),
      svgEl("circle", { cx: "12", cy: "12", r: "3" }),
      isOn ? svgEl("path", { d: "M3 3l18 18" }) : null
    ].filter(Boolean));
    const makeRawEyeButton = (btnId) => el("button", {
      type: "button",
      className: "btn sm raw-eye-btn" + (isRawShown ? " is-on" : ""),
      id: btnId,
      "aria-pressed": isRawShown ? "true" : "false",
      title: isRawShown ? "点击隐藏敏感原值，恢复脱敏视图" : "仅本机回环查看包含敏感列的未脱敏原始数据",
      onClick: () => { toggleRawEvidenceReveal(summaryCase.caseId); }
    }, [
      makeEyeIconSvg(isRawShown),
      el("span", { textContent: isRawShown ? "隐藏原值" : (revealRawEvidence && rawEvidenceLoading ? "读取中…" : "显示原值") })
    ]);
    const makeNormalToggleButton = () => (
      normalSamples.length > 0
        ? el("button", {
            type: "button",
            className: "btn sm" + (showNormalContrast ? " active" : ""),
            id: "detail-toggle-normal-btn",
            textContent: showNormalContrast ? "返回涉事样本" : ("对照正常样本 (" + normalSamples.length + ")"),
            onClick: () => {
              showNormalContrast = !showNormalContrast;
              renderDetail();
            }
          })
        : null
    );
    const makeViewActions = () => el("div", { className: "detail-actions-inline" }, [
      makeNormalToggleButton(),
      isPrivacyReview ? null : makeRawEyeButton("detail-toggle-raw-eye-btn"),
      el("button", {
        type: "button",
        className: "btn sm",
        id: "detail-open-raw-btn",
        textContent: isPrivacyReview ? "到原表核对 ↗" : "看原表 ↗",
        onClick: () => { jumpToRawSourceTab(firstJumpRowId); }
      }),
      el("button", {
        type: "button",
        className: "btn sm",
        id: "detail-open-diff-btn",
        textContent: "全部样本 (" + diffTabCount + ") →",
        onClick: () => { switchDetailPane("diff"); }
      })
    ].filter(Boolean));
    const quickActions = makeViewActions();
    const rawNoticePill = isPrivacyReview
      ? el("span", { className: "pill neutral", id: "privacy-review-sample-pill", textContent: "源表已有掩码" })
      : isRawShown
        ? el("span", { className: "pill warn", id: "detail-raw-unmasked-pill", textContent: "仅本机 · 原值未脱敏" })
        : null;
    if (quickNormal && showNormalContrast) {
      planPane.appendChild(el("div", {
        className: "detail-quick-card detail-normal-card" + (isRawShown ? " is-raw-unmasked" : ""),
        id: "detail-normal-compare-card",
      }, [
        el("div", { className: "section-title" }, [
          el("div", { className: "detail-actions-inline" }, [
            el("span", { textContent: "正常对照（未触发本问题，展示 " + quickNormal.shownCount + " / " + quickNormal.totalCount + " 行）" }),
            el("span", { className: isRawShown ? "pill warn" : "pill ok", textContent: isRawShown ? "含原值未脱敏" : "合规样本对照" })
          ]),
          quickActions
        ]),
        quickNormal.tableWrap
      ]));
    } else if (quickSample) {
      planPane.appendChild(el("div", { className: "detail-quick-card" + (isRawShown ? " is-raw-unmasked" : "") }, [
        el("div", { className: "section-title" }, [
          el("div", { className: "detail-actions-inline" }, [
            el("span", {
              textContent: isPrivacyReview
                ? "源表掩码样本（展示 " + quickSample.shownCount + " / " + quickSample.totalCount +
                  " 个掩码值；全列共 " + fmtNum(c.affectedCount || 0) + " 行）"
                : (quickSample.kind === "structured" || quickSample.kind === "conflict" ? "涉事数据样本" : "变更预览") +
                  "（显示 " + quickSample.shownCount + " / 共 " + fmtNum(typeof c.affectedCount === "number" ? c.affectedCount : quickSample.totalCount) + " 行）"
            }),
            rawNoticePill
          ].filter(Boolean)),
          quickActions
        ]),
        quickSample.tableWrap
      ]));
    } else {
      planPane.appendChild(el("div", { className: "detail-quick-card" + (isRawShown ? " is-raw-unmasked" : "") }, [
        el("div", { className: "section-title" }, [
          el("div", { className: "detail-actions-inline" }, [
            el("span", { textContent: isPrivacyReview ? "源表掩码样本" : "涉事数据样本" }),
            rawNoticePill
          ].filter(Boolean)),
          quickActions
        ]),
        el("div", {
          className: "empty",
          textContent: isPrivacyReview
            ? "当前没有可展示的掩码样本。可点击「到原表核对」；这不会改变上面的保留或删除选项。"
            : "当前案卷暂无结构化数据样本，可点击右上角「详情与依据」或「看原表」核对。"
        })
      ]));
    }

    bodyContainer.appendChild(planPane);

    // Sub-pane 2: Full Diff, Normal Contrast & Conflict Samples
    const diffPane = el("div", { className: "detail-subpane", id: "detail-pane-diff", role: "tabpanel" });
    if (effectiveTrialDiffs.length) {
      const fullDiffTable = renderStructuredCaseSampleTable(c, effectiveTrialDiffs, [], 25);
      if (fullDiffTable) {
        diffPane.appendChild(el("section", { className: "section" }, [
          el("h2", { className: "section-title" }, [
            el("div", { className: "detail-actions-inline" }, [
              el("span", { textContent: "试算变更 / 隔离样本" }),
              isRawShown ? el("span", { className: "pill warn", textContent: "仅本机 · 原值未脱敏" }) : null
            ].filter(Boolean)),
            el("div", { className: "detail-actions-inline" }, [
              el("span", { className: "muted", textContent: "展示 " + fullDiffTable.shownCount + " / " + effectiveTrialDiffs.length + " 条" }),
              makeRawEyeButton("diff-toggle-raw-eye-btn"),
              el("button", {
                type: "button",
                className: "btn sm",
                id: "diff-open-raw-btn",
                textContent: "看原表 ↗",
                onClick: () => { jumpToRawSourceTab(firstJumpRowId); }
              })
            ])
          ]),
          fullDiffTable.tableWrap
        ]));
      }
    }
    const fullNormalTable = renderNormalComparisonTable(c, normalSamples, 4);
    if (fullNormalTable) {
      diffPane.appendChild(el("section", { className: "section", id: "diff-normal-samples-section" }, [
        el("h2", { className: "section-title" }, [
          el("span", { textContent: "正常对照样本（未触发本问题）" }),
          el("span", { className: isRawShown ? "pill warn" : "pill ok", textContent: (isRawShown ? "含原值未脱敏 · 展示 " : "合规对照 · 展示 ") + fullNormalTable.shownCount + " 条" })
        ]),
        fullNormalTable.tableWrap
      ]));
    }
    if (effectiveConflictSamples.length) {
      const fullConflictTable = renderStructuredCaseSampleTable(c, [], effectiveConflictSamples, 25);
      if (fullConflictTable) {
        const conflictDiffSet = new Set(Array.isArray(c.conflictDiffColumns) ? c.conflictDiffColumns : []);
        const comparison = conflictComparison(c, effectiveConflictSamples);
        const badgeCols = comparison ? Array.from(comparison.all) : (targetCols.length > 0 ? targetCols : Array.from(conflictDiffSet));
        diffPane.appendChild(el("section", { className: "section" }, [
          el("h2", { className: "section-title" }, [
            el("span", { textContent: isPrivacyReview ? "源表中的掩码样本" : "原表涉事样本对照" }),
            el("div", { className: "detail-actions-inline" }, [
              badgeCols.length > 0
                ? el("span", { className: "pill warn", textContent: (comparison ? "差异列：" : "关注列：") + badgeCols.join("、") })
                : null,
              !effectiveTrialDiffs.length && !isPrivacyReview ? makeRawEyeButton("diff-toggle-raw-eye-btn") : null
            ].filter(Boolean))
          ]),
          fullConflictTable.tableWrap
        ]));
      }
    }
    if (!effectiveTrialDiffs.length && !effectiveConflictSamples.length && !fullNormalTable) {
      diffPane.appendChild(el("div", {
        className: "empty",
        textContent: isPrivacyReview ? "没有可展示的掩码样本，请使用「到原表核对」。" : "当前案卷无变更 Diff 或冲突样本"
      }));
    }
    bodyContainer.appendChild(diffPane);

    // Sub-pane 3: Diagnosis, Operators, SQL & Reference Evidence
    const evidencePane = el("div", { className: "detail-subpane", id: "detail-pane-evidence", role: "tabpanel" });
    evidencePane.appendChild(el("details", { className: "stage2-details", id: "case-stage2-details", open: "" }, [
      el("summary", { className: "stage2-summary", textContent: "诊断依据、拟执行算子与定位 SQL" }),
      el("div", { className: "stage2-body" }, stage2Items)
    ]));
    bodyContainer.appendChild(evidencePane);
    pane.appendChild(bodyContainer);

    // Zone 3: Fixed Footer (reject box + rule draft preview + 4-button action bar)
    const footer = el("div", { className: "detail-footer" });
    const rejectInput = el("textarea", {
      id: "reject-reason",
      className: "input",
      rows: "2",
      placeholder: "输入业务理由（引用具体值可用引号，如 '无' 或 '0' 为合法值，保留原值）"
    });
    const chipRow = el("div", { className: "chip-row" }, REJECT_PRESETS.map((text) =>
      el("button", {
        type: "button",
        className: "chip-btn",
        textContent: text,
        onClick: () => {
          const inp = document.getElementById("reject-reason");
          if (inp) {
            inp.value = text;
            inp.focus();
          }
        }
      })
    ));
    const rejectBtn = el("button", {
      type: "button",
      className: "btn primary",
      textContent: "提炼并回测",
      onClick: () => { void submitRejectAndDistill(); }
    });
    const closeRejectBtn = el("button", {
      type: "button",
      className: "btn sm",
      id: "close-reject-box-btn",
      textContent: "收起",
      onClick: () => {
        const box = document.getElementById("reject-box");
        if (box) box.className = "reject-box";
      }
    });
    const currentDistill = (state && state.distillMode) || "offline";
    const distillSelect = el("select", {
      id: "distill-mode-select",
      className: "compact-select",
      "aria-label": "提炼模式",
      onChange: (ev) => { void updateDistillMode(ev.target.value, ev.target); }
    }, [
      el("option", { value: "offline", textContent: "离线模板" }),
      el("option", { value: "redacted", textContent: "境内脱敏模型" }),
      el("option", { value: "local-llm", textContent: "本地/内网模型" })
    ]);
    distillSelect.value = currentDistill;
    const rejectTop = el("div", { className: "reject-top" }, [
      chipRow,
      el("div", { style: "display:inline-flex;align-items:center;gap:8px;" }, [
        el("label", { className: "inline-setting" }, ["提炼模式", distillSelect]),
        closeRejectBtn
      ])
    ]);
    const rejectBox = el("div", { id: "reject-box", className: "reject-box" }, [
      rejectTop,
      el("div", { className: "reject-row" }, [rejectInput, rejectBtn])
    ]);
    footer.appendChild(rejectBox);

    const rulePreview = el("div", { id: "rule-preview", className: "rule-preview" });
    footer.appendChild(rulePreview);

    const canApproveBtn = canDecide && c.canApprove !== false;
    const canQuarantineBtn = canDecide && c.canQuarantine !== false;
    const undoBtn = canUndoCase(c)
      ? el("button", {
          type: "button",
          className: "btn decision-btn tone-warn",
          id: "undo-case-btn",
          title: "撤销该已处理裁决，回到待裁决状态；已编译闸门需要重新编译",
          onClick: () => { void undoCaseDecision(); }
        }, ["撤销裁决", el("span", { className: "kbd", textContent: "U" })])
      : null;
    const actions = el("div", { className: "actions-bar" }, [
      el("button", {
        type: "button",
        className: "btn decision-btn " + (isPrivacyReview ? "tone-warn" : "tone-ok"),
        disabled: !canApproveBtn,
        title: canDecide && c.canApprove === false ? "该案卷仅支持隔离或驳回" : undefined,
        onClick: () => { void decideActive("APPROVED"); }
      }, [isPrivacyReview ? "保留掩码列" : "批准", el("span", { className: "kbd", textContent: "A" })]),
      el("button", {
        type: "button",
        className: "btn decision-btn " + (isPrivacyReview ? "tone-ok" : "tone-warn"),
        disabled: !canQuarantineBtn,
        title: canDecide && c.canQuarantine === false ? "该案卷仅支持批准或驳回" : undefined,
        onClick: () => { void decideActive("QUARANTINED"); }
      }, [isPrivacyReview ? "删除该列" : "隔离", el("span", { className: "kbd", textContent: "Q" })]),
      el("button", {
        type: "button",
        className: "btn decision-btn",
        id: "skip-case-btn",
        onClick: () => { stepCaseSelection(1); }
      }, ["跳过", el("span", { className: "kbd", textContent: "J" })]),
      undoBtn,
      el("button", {
        type: "button",
        className: "btn decision-btn decision-btn-reject tone-bad",
        id: "reject-and-distill-case-btn",
        disabled: !allowReject,
        onClick: () => { openRejectBox(); }
      }, ["驳回并提炼规则", el("span", { className: "kbd", textContent: "R" })])
    ].filter(Boolean));
    footer.appendChild(actions);
    pane.appendChild(footer);

    if (activeDraft && activeDraft.caseId === c.caseId) {
      renderRulePreview(activeDraft);
    } else {
      const existingRule = (state.rules || []).find((r) => r.sourceCaseId === c.caseId && r.stage !== "archived");
      if (existingRule) {
        renderRulePreview({
          caseId: c.caseId,
          rule: existingRule,
          backtest: state.backtests ? state.backtests[existingRule.id] : null
        });
      }
    }
    switchDetailPane(effectivePane);
  }

  function resolveArenaProbes() {
    const fromDemo = Array.isArray(demoPresetsCache.sqlProbes) ? demoPresetsCache.sqlProbes : [];
    const fromState = state && Array.isArray(state.probePresets) ? state.probePresets : [];
    if (fromDemo.length >= 4) return fromDemo.slice(0, 4);
    const merged = [...fromDemo];
    for (const item of fromState) {
      if (!merged.some((x) => x.sql === item.sql)) merged.push(item);
    }
    for (const fb of FALLBACK_SQL_PROBES) {
      if (merged.length >= 4) break;
      if (!merged.some((x) => (x.category || x.id) === fb.category || x.sql === fb.sql)) {
        merged.push(fb);
      }
    }
    return merged.slice(0, 4);
  }

  function renderProbePresets() {
    const box = document.getElementById("probe-presets");
    if (!box) return;
    clearNode(box);
    const presets = resolveArenaProbes();
    for (const p of presets) {
      const isDeny = p.kind === "deny" || p.expectBlocked === true || p.expected === "blocked" || ["pii", "raw_or_mix", "dml"].includes(p.category || p.id);
      box.appendChild(el("button", {
        type: "button",
        className: "btn sm",
        "data-probe-kind": p.category || p.id || (isDeny ? "deny" : "safe"),
        textContent: p.label || p.title || p.id || "预设查询",
        onClick: () => {
          const input = document.getElementById("probe-sql");
          if (input) input.value = p.sql || "";
          const fold = document.getElementById("delivery-sql-fold");
          if (fold) fold.open = true;
          void runProbeQuery(p.sql || "");
        }
      }));
    }
  }

  function elementChildCount(node) {
    if (!node) return 0;
    if (node.children && typeof node.children.length === "number") return node.children.length;
    if (node.childNodes && typeof node.childNodes.length === "number") return node.childNodes.length;
    return 0;
  }

  function deliveryStageHasTable(stage) {
    if (!stage) return false;
    if (typeof stage.querySelector === "function") return Boolean(stage.querySelector("table"));
    if (typeof stage.findAll === "function") {
      return stage.findAll((n) => String(n.tagName || "").toUpperCase() === "TABLE").length > 0;
    }
    return false;
  }

  function syncDeliveryLayout() {
    const pane = document.getElementById("delivery-pane-sql");
    const box = document.getElementById("probe-result");
    const stage = document.getElementById("delivery-preview-stage");
    if (!pane) return;
    const hasQuery = elementChildCount(box) > 0;
    const hasTable = deliveryStageHasTable(stage);
    if (hasQuery) pane.classList.add("has-query");
    else pane.classList.remove("has-query");
    if (!hasQuery && !hasTable) pane.classList.add("is-sparse");
    else pane.classList.remove("is-sparse");
    if (stage) {
      if (hasQuery) stage.classList.add("hidden");
      else stage.classList.remove("hidden");
    }
  }

  function readDeliverySnapshot() {
    const cons = (state && state.conservation) || { raw: 0, clean: 0, quarantined: 0, deduplicated: 0 };
    const raw = cons.raw || 0;
    const clean = cons.clean || 0;
    const quarantined = cons.quarantined || 0;
    const deduplicated = cons.deduplicated || 0;
    const balanced = raw === (clean + quarantined + deduplicated);
    const rd = state && state.deliveryReadiness ? state.deliveryReadiness : null;
    const pending = state && Array.isArray(state.cases)
      ? state.cases.filter(isPendingCase).length
      : ((state && state.pendingCount) || 0);
    const gateAvailable = Boolean((state && state.gateAvailable) || (rd && rd.gateAvailable));
    const gateMatch = rd ? Boolean(rd.gateMatchesCurrentManifest) : gateAvailable;
    const drift = Boolean(state && state.sourceDrift);
    const excluded = rd && Array.isArray(rd.excludedColumns)
      ? rd.excludedColumns
      : (state && Array.isArray(state.excludedColumns) ? state.excludedColumns : []);
    const hasSession = Boolean(state && state.hasSession !== false);
    let hardBlock = false;
    let blockReason = "";
    let blockAction = null;
    let blockTone = "warn";
    if (!hasSession) {
      hardBlock = true;
      blockReason = "尚未打开数据表。";
      blockTone = "bad";
    } else if (drift) {
      hardBlock = true;
      blockReason = "源表已变化，当前闸门对不上这张表。请重新扫描后再编译。";
      blockAction = "home";
      blockTone = "bad";
    } else if (!gateAvailable) {
      hardBlock = true;
      blockReason = "闸门尚未编译，还不能把这张表交给下游。";
      blockAction = "compile";
      blockTone = "bad";
    } else if (!gateMatch) {
      hardBlock = true;
      blockReason = "闸门与当前案卷或规则不一致，需要重新编译。";
      blockAction = "compile";
      blockTone = "bad";
    } else if (!balanced) {
      blockReason = "行数不守恒，先不要当作可交付表。";
      blockAction = "compile";
      blockTone = "bad";
    } else if (pending > 0) {
      blockReason = "还有 " + pending + " 项待裁决。可以预览，但还不是最终交付。";
      blockAction = "review";
    }
    const ready = hasSession && !hardBlock && pending === 0 && balanced && gateAvailable && gateMatch && !drift;
    return {
      raw, clean, quarantined, deduplicated, balanced, pending,
      gateAvailable, gateMatch, drift, excluded, hardBlock,
      blockReason, blockAction, blockTone, ready, rd, hasSession
    };
  }

  function runDeliveryBlockAction(action) {
    if (action === "home") {
      openHomeView();
      return;
    }
    switchTab("review");
    if (action === "compile") {
      const btn = document.getElementById("compile-gate");
      if (btn && typeof btn.focus === "function") btn.focus();
    }
  }

  function renderDeliveryHome() {
    const snap = readDeliverySnapshot();
    const verdict = document.getElementById("delivery-verdict");
    if (verdict) {
      clearNode(verdict);
      const gateText = snap.drift
        ? "源表已变"
        : (snap.gateAvailable && snap.gateMatch ? "闸门一致" : (snap.gateAvailable ? "闸门待重编译" : "闸门待编译"));
      const gateTone = snap.drift || (snap.gateAvailable && !snap.gateMatch) ? "bad" : (snap.gateAvailable && snap.gateMatch ? "ok" : "neutral");
      verdict.appendChild(el("div", { className: "delivery-verdict-main" }, [
        el("div", { className: "eq", "aria-label": "行守恒" }, [
          el("span", { textContent: "原表 " + fmtNum(snap.raw) }),
          el("span", { className: "op", textContent: "=" }),
          el("span", { className: "ok", textContent: "洁净 " + fmtNum(snap.clean) }),
          el("span", { className: "op", textContent: "+" }),
          el("span", { className: "warn", textContent: "隔离 " + fmtNum(snap.quarantined) }),
          el("span", { className: "op", textContent: "+" }),
          el("span", { className: "info", textContent: "去重 " + fmtNum(snap.deduplicated) })
        ]),
        el("div", { className: "delivery-verdict-pills" }, [
          el("span", { className: "pill " + gateTone, textContent: gateText }),
          el("span", { className: "pill neutral", textContent: "剥离 " + snap.excluded.length + " 列" }),
          el("span", { className: "pill " + (snap.pending > 0 ? "warn" : "ok"), textContent: "待裁 " + fmtNum(snap.pending) })
        ])
      ]));
      verdict.appendChild(el("span", {
        className: "pill " + (snap.ready ? "ok" : "warn"),
        id: "delivery-ready-pill",
        textContent: snap.ready ? "可以交付" : "还不能交付"
      }));
    }

    const title = document.getElementById("delivery-preview-title");
    const meta = document.getElementById("delivery-preview-meta");
    const stage = document.getElementById("delivery-preview-stage");
    const tp = state && state.tablePreview ? state.tablePreview : null;
    const previewRows = tp && Array.isArray(tp.cleanPreviewRows) ? tp.cleanPreviewRows : [];
    let previewCols = tp && Array.isArray(tp.cleanColumns) ? tp.cleanColumns.filter((col) => col && col !== "_row_id") : [];
    if (!previewCols.length && previewRows[0] && typeof previewRows[0] === "object") {
      previewCols = Object.keys(previewRows[0]).filter((col) => col !== "_row_id");
    }
    previewCols = previewCols.slice(0, 10);
    const showTable = previewRows.length > 0 && previewCols.length > 0;
    if (title) {
      title.textContent = snap.hardBlock ? "试算抽样" : (snap.ready ? "洁净交付表" : "洁净视图抽样");
    }
    if (meta) {
      if (!showTable) meta.textContent = snap.gateAvailable ? "当前没有洁净抽样" : "编译后显示洁净表";
      else if (snap.hardBlock) meta.textContent = "试算抽样 · 不是交付表 · 前 " + Math.min(8, previewRows.length) + " 行";
      else if (snap.ready) meta.textContent = "clean_verified_view · 前 " + Math.min(8, previewRows.length) + " 行";
      else meta.textContent = "洁净视图 · 前 " + Math.min(8, previewRows.length) + " 行";
    }
    if (stage) {
      clearNode(stage);
      if (snap.blockReason) {
        const actionLabel = snap.blockAction === "home" ? "返回主页重扫" : (snap.blockAction === "review" ? "回去裁决" : "回去编译");
        stage.appendChild(el("div", { className: "delivery-block" + (snap.blockTone === "bad" ? " bad" : "") }, [
          el("p", { textContent: snap.blockReason }),
          snap.blockAction ? el("button", {
            type: "button",
            className: "btn primary",
            id: "delivery-block-action",
            textContent: actionLabel,
            onClick: () => { runDeliveryBlockAction(snap.blockAction); }
          }) : null
        ]));
      }
      if (showTable) {
        stage.appendChild(buildSampleDataTable(previewRows, previewCols, new Set(), true, 8));
      } else if (!snap.blockReason) {
        stage.appendChild(el("div", { className: "empty", textContent: "当前没有可展示的洁净行" }));
      }
    }

    const list = document.getElementById("delivery-readiness-list");
    if (list) {
      clearNode(list);
      const nerOn = Boolean(snap.rd && snap.rd.nerAvailable);
      const nerLabel = snap.rd ? (nerOn ? "ONNX 已就绪" : "正则兜底") : "未确认";
      const items = [
        { label: "物理剥离敏感列", status: snap.excluded.length ? ("已剥离 " + snap.excluded.length + " 列") : "无敏感列", tone: "ok" },
        { label: "自由文本本地净化", status: nerLabel, tone: nerOn ? "ok" : "warn" },
        { label: "冲突行隔离", status: "隔离 " + fmtNum(snap.quarantined) + " 行", tone: "accent" },
        { label: "待人工拍板清零", status: snap.pending === 0 ? "已清零" : ("剩 " + snap.pending + " 项"), tone: snap.pending === 0 ? "ok" : "warn" }
      ];
      for (const it of items) {
        list.appendChild(el("div", { className: "checklist-row" }, [
          el("span", { textContent: it.label }),
          el("span", { className: "pill " + it.tone, textContent: it.status })
        ]));
      }
    }
    syncDeliveryLayout();
  }

  function renderRecheckPresets() {
    const sel = document.getElementById("recheck-preset-select");
    const pathInp = document.getElementById("recheck-target-path");
    if (!sel) return;
    const prevVal = sel.value;
    clearNode(sel);
    const datasets = Array.isArray(demoPresetsCache.datasets) ? demoPresetsCache.datasets : [];
    const curFile = state && state.sourceFile ? String(state.sourceFile) : "";
    const sorted = [...datasets].sort((a, b) => {
      const aNext = String(a.fileName || a.path || "").includes("next_month") ? 0 : 1;
      const bNext = String(b.fileName || b.path || "").includes("next_month") ? 0 : 1;
      if (aNext !== bNext) return aNext - bNext;
      const aSame = String(a.fileName || "") === curFile ? 1 : 0;
      const bSame = String(b.fileName || "") === curFile ? 1 : 0;
      return aSame - bSame;
    });
    if (!sorted.length) {
      sel.appendChild(el("option", { value: "", textContent: "手工输入路径或等待预设加载…" }));
      return;
    }
    for (const d of sorted) {
      sel.appendChild(el("option", {
        value: d.path || "",
        textContent: (d.label || d.fileName || d.path) + (d.fileName === curFile ? " (当前表)" : "")
      }));
    }
    if (prevVal && sorted.some((x) => x.path === prevVal)) {
      sel.value = prevVal;
    } else if (sorted[0] && sorted[0].path) {
      sel.value = sorted[0].path;
      if (pathInp && !pathInp.value.trim()) {
        pathInp.value = sorted[0].path;
      }
    }
  }

  function renderVerifySection(data) {
    const strip = document.getElementById("chain-strip");
    const checksBox = document.getElementById("verify-checks");
    if (!strip || !checksBox) return;
    clearNode(strip);
    clearNode(checksBox);
    if (!data) return;

    const nodes = Array.isArray(data.nodes) ? data.nodes : [];
    if (nodes.length === 0) {
      strip.appendChild(el("span", { className: "muted", textContent: "本次会话尚无操作链节点" }));
    } else {
      nodes.forEach((n, idx) => {
        if (idx > 0) strip.appendChild(el("span", { className: "chain-arrow", textContent: "→" }));
        strip.appendChild(el("div", { className: "chain-node " + (n.ok ? "ok" : "bad") }, [
          el("span", { textContent: "#" + n.seq + " " + n.command }),
          el("span", { className: "muted", textContent: n.shortHash })
        ]));
      });
    }

    if (data.gate && data.gate.available) {
      const checks = Array.isArray(data.gate.checks) ? data.gate.checks : [];
      if (checks.length) {
        const thead = el("thead", {}, [
          el("tr", {}, [
            el("th", { textContent: "验真项" }),
            el("th", { textContent: "状态" })
          ])
        ]);
        const tbody = el("tbody", {}, checks.map((ch) => {
          const st = ch.status || (ch.passed ? "pass" : "unverified");
          const pillCls = st === "pass" ? "ok" : st === "missing" ? "warn" : st === "failed" ? "bad" : "neutral";
          const stText = st === "pass" ? "PASS" : st === "missing" ? "缺失" : st === "failed" ? "FAILED" : "未确认";
          return el("tr", {}, [
            el("td", { textContent: ch.label || ch.name }),
            el("td", {}, [el("span", { className: "pill " + pillCls, textContent: stText })])
          ]);
        }));
        checksBox.appendChild(el("div", { className: "table-wrap" }, [el("table", {}, [thead, tbody])]));
      }
      if (data.gate.ok === false && data.gate.message) {
        checksBox.appendChild(el("div", { className: "shield-banner bad" }, [
          el("span", { textContent: (data.gate.code || "CHAIN_BROKEN") + " · " + data.gate.message })
        ]));
      }
    } else {
      checksBox.appendChild(el("span", { className: "pill neutral", textContent: "未检测到 verified_gate.duckdb" }));
    }
  }

  function renderOutboundDrawer(data) {
    const box = document.getElementById("outbound-drawer");
    if (!box) return;
    clearNode(box);
    if (!outboundOpen) {
      box.className = "drawer";
      return;
    }
    box.className = "drawer show";
    if (!data || !Array.isArray(data.files) || data.files.length === 0) {
      box.appendChild(el("div", { className: "outbound-meta" }, [
        el("span", { className: "pill ok", textContent: "离线模式 · 0 字节出域" }),
        el("span", { className: "muted", textContent: "模式 " + ((data && data.mode) || "offline") })
      ]));
      return;
    }
    const detectorLabels = [
      ["column-rules", "L1 列级规则"],
      ["value-rules", "L2 值级校验"],
      ["known-values", "L3 <8B 已知值"],
      ["ner", "L4 本地 37M NER"]
    ];
    for (const f of data.files) {
      if (f.valid === false) {
        box.appendChild(el("div", { className: "outbound-meta" }, [
          el("code", { className: "mono-tag", textContent: f.filename }),
          el("span", { className: "pill bad", textContent: "已阻断 · " + (f.error || "无效出域载荷") })
        ]));
        continue;
      }
      box.appendChild(el("div", { className: "outbound-meta" }, [
        el("code", { className: "mono-tag", textContent: f.filename }),
        el("span", { className: "pill " + (f.zeroRawRowsAsserted ? "ok" : "warn"), textContent: f.zeroRawRowsAsserted ? "0 原始行断言" : "受限摘要" }),
        el("span", { className: "pill neutral", textContent: "屏蔽列 " + f.redactedColumnsCount }),
        el("span", { className: "pill neutral", textContent: fmtNum(f.bytes) + " B" }),
        f.model ? el("span", { className: "pill neutral", textContent: f.model }) : null,
        f.sha256 ? el("code", { className: "mono-tag", textContent: f.sha256.slice(0, 12) }) : null
      ]));
      if (f.auditSummary && f.auditSummary.byDetector) {
        const byDet = f.auditSummary.byDetector;
        const maxDet = Math.max(1, ...detectorLabels.map(([k]) => Number(byDet[k] || 0)));
        const grid = el("div", { className: "outbound-summary-grid" }, [
          el("div", { className: "sub-label" }, [
            el("span", { textContent: "四层脱敏归因分布" }),
            el("span", { className: "tabular", textContent: "共拦截 " + fmtNum(f.auditSummary.total || 0) + " 次" })
          ])
        ]);
        for (const [k, label] of detectorLabels) {
          const val = Number(byDet[k] || 0);
          const fill = el("i");
          fill.style.width = (val > 0 ? Math.max(6, Math.round((val / maxDet) * 100)) : 0) + "%";
          grid.appendChild(el("div", { className: "outbound-bar-row" }, [
            el("span", { textContent: label }),
            el("div", { className: "outbound-bar-track" }, [fill]),
            el("span", { className: "dist-n", textContent: fmtNum(val) })
          ]));
        }
        box.appendChild(grid);
      }
      if (f.previewJson) {
        box.appendChild(el("details", { className: "stage2-details" }, [
          el("summary", { className: "stage2-summary", textContent: "查看出域摘要载荷 JSON" }),
          el("pre", { className: "code-pre", textContent: f.previewJson })
        ]));
      }
    }
  }

  function renderNerSandboxResult(body) {
    const box = document.getElementById("ner-sandbox-result");
    const meta = document.getElementById("ner-sandbox-meta");
    if (!box) return;
    clearNode(box);
    if (!body || !body.ok) {
      const msg = (body && body.error && body.error.message) || "本地脱敏扫描不可用";
      box.appendChild(el("div", { className: "shield-banner bad" }, [el("span", { textContent: msg })]));
      if (meta) meta.textContent = "";
      return;
    }
    const d = body.data || body;
    const maskedText = typeof d.maskedText === "string" ? d.maskedText : String(d.redactedText || "");
    const engine = d.engine || "regex-fallback";
    const latency = typeof d.latencyMs === "number" ? d.latencyMs : (typeof d.latency_ms === "number" ? d.latency_ms : null);
    const entities = Array.isArray(d.entities) ? d.entities : (Array.isArray(d.detections) ? d.detections : (Array.isArray(d.spans) ? d.spans : []));

    const engineLabel = engine === "onnx-local" ? "ONNX 本地模型" : engine === "regex-fallback" ? "确定性规则兜底" : String(engine);
    if (meta) {
      meta.textContent = latency !== null ? (latency.toFixed(1) + " ms") : "";
    }
    box.appendChild(el("div", { className: "ner-meta-row" }, [
      el("span", { className: "pill " + (engine === "onnx-local" ? "ok" : "warn"), textContent: engineLabel }),
      d.sourceColumn ? el("span", { className: "pill accent", textContent: "当前表样本 · " + d.sourceColumn + (d.sourceRowId !== undefined ? " #" + d.sourceRowId : "") }) : null,
      el("span", { className: "pill neutral", textContent: "检出实体 " + entities.length + " 处" }),
      latency !== null ? el("span", { className: "mono-tag", textContent: latency.toFixed(1) + " ms" }) : null
    ]));
    box.appendChild(el("pre", { className: "code-pre", textContent: maskedText || "(空输出)" }));
    if (entities.length) {
      const chips = el("div", { className: "chip-list" });
      for (const ent of entities.slice(0, 16)) {
        const kind = ent.kind || ent.type || "PII";
        const det = ent.detector || ent.source || "";
        const ph = ent.maskedToken || ent.placeholder || ent.token || "";
        const label = kind + (det ? " · " + det : "") + (ph ? " → " + ph : "");
        chips.appendChild(el("span", { className: "pill accent", textContent: label }));
      }
      box.appendChild(chips);
    }
  }

  function renderProbeResult(payload) {
    const box = document.getElementById("probe-result");
    if (!box) return;
    clearNode(box);
    if (!payload) {
      syncDeliveryLayout();
      return;
    }

    if (Array.isArray(payload.astGates) && payload.astGates.length) {
      box.appendChild(el("div", { className: "ast-pipeline", id: "probe-ast-pipeline" }, payload.astGates.map((g) => {
        const st = g.status === "pass" ? "pass" : g.status === "blocked" ? "blocked" : "skipped";
        const icon = st === "pass" ? "✓ " : st === "blocked" ? "✕ " : "– ";
        return el("span", { className: "ast-gate-chip " + st, textContent: icon + g.label });
      })));
    }

    if (!payload.ok) {
      const err = payload.error || {};
      box.appendChild(el("div", { className: "shield-banner bad anim-shake" }, [
        el("span", { textContent: "BLOCKED · " + (err.code || "QUERY_REJECTED") + (err.stage ? " [" + err.stage + "]" : "") }),
        el("span", { textContent: err.humanReason || err.message || "查询被闸门拒绝" })
      ]));
      if (err.bareTableRisk || err.suggestedSafeSql) {
        box.appendChild(el("div", { className: "bare-contrast-strip", id: "probe-bare-contrast" }, [
          el("span", { textContent: "裸表对照风险：" + (err.bareTableRisk || "未受控原表存在越权或错算风险") }),
          err.suggestedSafeSql ? el("button", {
            type: "button",
            className: "btn sm ok-soft probe-safe-retry-btn",
            textContent: /\\bGROUP\\s+BY\\b/i.test(err.suggestedSafeSql) ? "试跑合规分组查询" : "试跑合规安全查询",
            onClick: () => {
              const input = document.getElementById("probe-sql");
              if (input) input.value = err.suggestedSafeSql;
              void runProbeQuery(err.suggestedSafeSql);
            }
          }) : null
        ]));
      }
      if (err.message && err.humanReason && err.message !== err.humanReason) {
        box.appendChild(el("details", { className: "stage2-details" }, [
          el("summary", { className: "stage2-summary", textContent: "查看底层校验详情" }),
          el("pre", { className: "code-pre", textContent: err.message })
        ]));
      }
      syncDeliveryLayout();
      return;
    }

    const r = payload.metering_receipt || {};
    const rowsReturned = typeof payload.returned_rows === "number"
      ? payload.returned_rows
      : (typeof r.rows_returned === "number" ? r.rows_returned : (payload.rows || []).length);
    const rowsScanned = typeof r.rows_scanned === "number" ? fmtNum(r.rows_scanned) : "—";
    const latency = typeof r.latency_ms === "number" ? r.latency_ms.toFixed(1) + " ms" : "—";
    const saved = typeof r.estimated_raw_tokens_saved === "number" ? fmtNum(r.estimated_raw_tokens_saved) + " tokens" : "—";

    box.appendChild(el("div", { className: "shield-banner ok" }, [
      el("span", { textContent: "PASS · 返回 " + fmtNum(rowsReturned) + " 行" + (payload.truncated ? "（已截断）" : "") }),
      el("span", { textContent: "耗时 " + latency })
    ]));
    box.appendChild(el("div", { className: "receipt-strip" }, [
      el("span", { textContent: "rows_scanned: " + rowsScanned }),
      el("span", { textContent: "rows_returned: " + fmtNum(rowsReturned) }),
      el("span", { textContent: "latency_ms: " + latency }),
      el("span", { textContent: "tokens_saved: " + saved })
    ]));

    const cols = Array.isArray(payload.columns) ? payload.columns.slice(0, 8) : [];
    const rows = Array.isArray(payload.rows) ? payload.rows.slice(0, 10) : [];
    if (cols.length && rows.length) {
      const thead = el("thead", {}, [el("tr", {}, cols.map((k) => el("th", { textContent: k })))]);
      const tbody = el("tbody", {}, rows.map((row) =>
        el("tr", {}, cols.map((k) => el("td", { textContent: row[k] === null || row[k] === undefined ? "NULL" : String(row[k]) })))
      ));
      box.appendChild(el("div", { className: "table-wrap" }, [el("table", { className: "mono-table" }, [thead, tbody])]));
    }
    if (payload.metering_receipt || payload.data_gate_meta) {
      box.appendChild(el("details", { className: "stage2-details" }, [
        el("summary", { className: "stage2-summary", textContent: "查看计量凭据 (metering_receipt)" }),
        el("pre", { className: "code-pre", textContent: JSON.stringify({ metering_receipt: payload.metering_receipt, data_gate_meta: payload.data_gate_meta }, null, 2) })
      ]));
    }
    syncDeliveryLayout();
  }

  function evaluateTamperDrillPass(d, steps) {
    if (!d || typeof d !== "object") return false;
    const hasFailedStep = Array.isArray(steps) && steps.some((st) => st.rawStatus === "fail" || String(st.status || "").toLowerCase() === "fail");
    return d.intactBefore === true && d.tamperedDetected === true && !hasFailedStep;
  }

  function renderTamperDrillResult(body) {
    const box = document.getElementById("tamper-drill-result");
    if (!box) return;
    clearNode(box);
    if (!body || !body.ok) {
      box.appendChild(el("div", { className: "shield-banner bad", "data-drill-result": "fail" }, [
        el("span", { textContent: (body && body.error && body.error.message) || "副本篡改检测失败" })
      ]));
      return;
    }
    const d = body.data || body;
    const steps = Array.isArray(d.steps) && d.steps.length
      ? d.steps.map((s, idx) => {
          const rawStatus = String(s.status || (s.passed === false ? "fail" : "")).toLowerCase();
          const stepTitle = s.label || s.title || s.name || TAMPER_STEP_LABELS[s.step] || ("步骤 " + (idx + 1));
          const stepDetail = s.detail || s.message || "";
          if (rawStatus === "pass") {
            return { rawStatus: "pass", title: stepTitle, detail: stepDetail, badge: "PASS", tone: "ok", pillTone: "ok" };
          }
          if (rawStatus === "blocked") {
            const codePart = s.errorCode || s.code || d.errorCode || "";
            return {
              rawStatus: "blocked",
              title: stepTitle,
              detail: stepDetail,
              badge: codePart ? ("已拦截 · " + codePart) : "已拦截",
              tone: "ok",
              pillTone: "accent"
            };
          }
          if (rawStatus === "tampered" || rawStatus === "injected") {
            return { rawStatus, title: stepTitle, detail: stepDetail, badge: "已注入篡改", tone: "warn", pillTone: "warn" };
          }
          return {
            rawStatus: "fail",
            title: stepTitle,
            detail: stepDetail,
            badge: "FAIL" + (s.errorCode ? " · " + s.errorCode : ""),
            tone: "bad",
            pillTone: "bad"
          };
        })
      : [];

    const overallPass = evaluateTamperDrillPass(d, steps);
    const failReason = d.errorMessage || (d.intactBefore !== true ? "初始副本验真未通过" : d.tamperedDetected !== true ? "篡改未被拦截" : "存在失败步骤");
    const summaryText = overallPass
      ? ("副本篡改检测通过 · " + (d.errorCode ? "检出 " + d.errorCode : "篡改已拦截"))
      : ("副本篡改检测失败 (FAIL) · " + failReason);
    box.appendChild(el("div", {
      className: "shield-banner " + (overallPass ? "ok" : "bad"),
      "data-drill-result": overallPass ? "pass" : "fail"
    }, [
      el("span", { textContent: summaryText }),
      d.originalHeadHash ? el("code", { className: "mono-tag", textContent: String(d.originalHeadHash).slice(0, 12) }) : null
    ]));

    if (d.tamperTarget && d.tamperTarget.table) {
      box.appendChild(el("div", { className: "chip-list" }, [
        el("span", {
          className: "pill warn",
          textContent: "篡改靶标：" + d.tamperTarget.table + "." + (d.tamperTarget.column || "?") + (d.tamperTarget.rowId !== null && d.tamperTarget.rowId !== undefined ? " #" + d.tamperTarget.rowId : "")
        })
      ]));
    }

    if (steps.length) {
      const list = el("div", { className: "drill-steps" });
      for (const st of steps) {
        list.appendChild(el("div", { className: "drill-step " + st.tone, "data-step-status": st.rawStatus }, [
          el("div", { className: "drill-step-left" }, [
            el("strong", { textContent: st.title }),
            st.detail ? el("span", { className: "muted", textContent: st.detail }) : null
          ]),
          el("span", { className: "pill " + st.pillTone, textContent: st.badge })
        ]));
      }
      box.appendChild(list);
    }
    if (d.beforeContentHashes && typeof d.beforeContentHashes === "object") {
      box.appendChild(el("details", { className: "stage2-details" }, [
        el("summary", { className: "stage2-summary", textContent: "查看篡改前流式表内容 SHA-256 锚点" }),
        el("pre", { className: "code-pre", textContent: JSON.stringify(d.beforeContentHashes, null, 2) })
      ]));
    }
  }

  function renderBatchRecheckResult(body) {
    const box = document.getElementById("batch-recheck-result");
    if (!box) return;
    clearNode(box);
    if (!body || !body.ok) {
      box.appendChild(el("div", { className: "shield-banner bad" }, [
        el("span", { textContent: (body && body.error && body.error.message) || "复检失败" })
      ]));
      return;
    }
    const d = body.data || body;
    const cp = d.crossPeriod || null;
    if (cp && typeof cp === "object") {
      box.appendChild(el("div", { className: "chip-list" }, [
        el("code", { className: "mono-tag", textContent: "下期样本：" + cp.targetFile }),
        el("span", { className: "pill neutral", textContent: fmtNum(cp.rowCount) + " 行" }),
        el("span", { className: "pill accent", textContent: "生效规则 " + fmtNum(cp.activeRulesCount) + " 条" })
      ]));
      box.appendChild(el("div", { className: "cross-period-hero", id: "cross-period-hero" }, [
        el("div", { className: "cp-metric" }, [
          el("div", { className: "cp-metric-k", textContent: "命中异常行数对照" }),
          el("div", { className: "cp-metric-v", textContent: fmtNum(cp.beforeAffectedRows) + " → " + fmtNum(cp.afterAffectedRows) })
        ]),
        el("div", { className: "cp-metric highlight" }, [
          el("div", { className: "cp-metric-k", textContent: "规则消除误报行数" }),
          el("div", { className: "cp-metric-v", textContent: "-" + fmtNum(cp.eliminatedFalsePositiveRows) + " 行" })
        ]),
        el("div", { className: "cp-metric" }, [
          el("div", { className: "cp-metric-k", textContent: "离线复诊耗时" }),
          el("div", { className: "cp-metric-v", textContent: (typeof cp.elapsedMs === "number" ? cp.elapsedMs.toFixed(1) : "0") + " ms" })
        ]),
        el("div", { className: "cp-metric highlight" }, [
          el("div", { className: "cp-metric-k", textContent: "外网流量 / AI Token" }),
          el("div", { className: "cp-metric-v", textContent: fmtNum(cp.outboundBytes || 0) + " B · " + fmtNum(cp.tokensUsed || 0) + " Token" })
        ])
      ]));
      if (Array.isArray(cp.eliminatedFindings) && cp.eliminatedFindings.length) {
        const thead = el("thead", {}, [el("tr", {}, [el("th", { textContent: "病灶" }), el("th", { textContent: "命中前" }), el("th", { textContent: "命中后" })])]);
        const tbody = el("tbody", {}, cp.eliminatedFindings.map((ef) => el("tr", {}, [
          el("td", { textContent: ef.title || ef.findingId }),
          el("td", { className: "tabular", textContent: fmtNum(ef.beforeRows) + " 行" }),
          el("td", { className: "tabular", textContent: fmtNum(ef.afterRows) + " 行" })
        ])));
        box.appendChild(el("details", { className: "stage2-details" }, [
          el("summary", { className: "stage2-summary", textContent: "查看消除误报分项明细 (" + cp.eliminatedFindings.length + " 项)" }),
          el("div", { className: "table-wrap" }, [el("table", {}, [thead, tbody])])
        ]));
      }
    }

    const rows = Array.isArray(d.results) ? d.results : (Array.isArray(d.sheets) ? d.sheets : (Array.isArray(d.runs) ? d.runs : (Array.isArray(d.items) ? d.items : [])));
    if (!rows.length) {
      if (!cp) {
        box.appendChild(el("div", { className: "empty", textContent: "当前无其他工作表或历史任务可复检" }));
      }
      return;
    }
    const thead = el("thead", {}, [
      el("tr", {}, [
        el("th", { textContent: "工作表 / 任务" }),
        el("th", { textContent: "健康度" }),
        el("th", { textContent: "等级" }),
        el("th", { textContent: "病灶数" }),
        el("th", { textContent: "状态" })
      ])
    ]);
    const tbody = el("tbody", {}, rows.map((r) => {
      const score = typeof r.score === "number" ? r.score : (typeof r.healthScore === "number" ? r.healthScore : null);
      const grade = r.grade || r.healthGrade || "—";
      const findings = typeof r.findingCount === "number" ? r.findingCount : (typeof r.findingsCount === "number" ? r.findingsCount : 0);
      const st = String(r.status || (r.ok === false ? "fail" : "pass"));
      const stLower = st.toLowerCase();
      const tone = (stLower === "ok" || stLower === "checked" || stLower === "pass" || stLower === "improved")
        ? "ok"
        : (stLower === "fail" || stLower === "failed" || stLower === "error")
          ? "bad"
          : "warn";
      return el("tr", {}, [
        el("td", { textContent: r.label || r.sheetName || r.sourceFile || r.name || r.runId || "—" }),
        el("td", { className: "tabular", textContent: score !== null ? score.toFixed(1) : "—" }),
        el("td", { textContent: String(grade) }),
        el("td", { className: "tabular", textContent: fmtNum(findings) }),
        el("td", {}, [el("span", { className: "pill " + tone, textContent: st })])
      ]);
    }));
    box.appendChild(el("div", { className: "table-wrap" }, [el("table", {}, [thead, tbody])]));
  }

  function renderStaticPurificationChecklist() {
    const box = document.getElementById("static-purification-checklist");
    if (!box) return;
    clearNode(box);
    const rd = state && state.deliveryReadiness ? state.deliveryReadiness : null;
    const pm = lastPurificationManifest || null;
    if (!rd && !pm) {
      box.appendChild(el("div", { className: "muted", textContent: "加载会话后自动生成静态净表净化清单" }));
      return;
    }
    const exclCount = pm
      ? (Array.isArray(pm.excludedColumns) ? pm.excludedColumns.length : 0)
      : (rd && Array.isArray(rd.excludedColumns) ? rd.excludedColumns.length : 0);
    const nerOnnx = pm
      ? (Boolean(pm.freeTextNerApplied) && !/(?:回退|fallback|降级|未启用|兜底)/i.test(String(pm.freeTextNerStatus || "")))
      : Boolean(rd && rd.nerAvailable);
    const nerLabel = pm ? pm.freeTextNerStatus : (nerOnnx ? "ONNX 37M 已就绪" : "正则兜底 (含告警)");
    const quarRows = pm ? (pm.quarantinedRowCount || 0) : (rd ? (rd.quarantinedRows || 0) : 0);
    const pendingCnt = state && Array.isArray(state.cases) ? state.cases.filter(isPendingCase).length : 0;

    const items = [
      { label: "物理剥离敏感列", status: exclCount > 0 ? "已剥离 " + exclCount + " 列" : "无敏感列", tone: "ok" },
      { label: "自由文本本地净化", status: nerLabel, tone: nerOnnx ? "ok" : "warn" },
      { label: "冲突行隔离与导出分流", status: "隔离 " + fmtNum(quarRows) + " 行", tone: "accent" },
      { label: "待人工拍板项清零", status: pendingCnt === 0 ? "已清零" : ("剩 " + pendingCnt + " 项待裁"), tone: pendingCnt === 0 ? "ok" : "warn" }
    ];
    for (const it of items) {
      box.appendChild(el("div", { className: "checklist-row" }, [
        el("span", { textContent: it.label }),
        el("span", { className: "pill " + it.tone, textContent: it.status })
      ]));
    }
  }

  function renderDeliveryArtifacts() {
    const box = document.getElementById("delivery-export-list");
    if (!box) return;
    clearNode(box);
    if (!lastDeliveryArtifacts.length) return;
    const list = el("div", { className: "artifact-list" });
    for (const art of lastDeliveryArtifacts) {
      const displayName = art.fileName || art.filename || "artifact";
      list.appendChild(el("div", { className: "artifact-row" }, [
        el("div", { className: "chip-list" }, [
          el("code", { className: "mono-tag", textContent: displayName }),
          typeof art.sizeBytes === "number" ? el("span", { className: "pill neutral", textContent: fmtBytes(art.sizeBytes) }) : null
        ]),
        el("button", {
          type: "button",
          className: "btn sm",
          textContent: "重新下载",
          onClick: () => { void downloadAuthedArtifact(art.downloadUrl, displayName); }
        })
      ]));
    }
    box.appendChild(list);
  }

  function openRejectBox() {
    const c = activeCase();
    if (!canRejectCase(c)) return;
    const box = document.getElementById("reject-box");
    const input = document.getElementById("reject-reason");
    if (!box || !input) return;
    box.className = "reject-box show";
    if (typeof box.scrollIntoView === "function") {
      box.scrollIntoView({ block: "nearest" });
    }
    input.focus();
  }

  function closeRulesDrawer() {
    if (!rulesDrawerOpen) return;
    rulesDrawerOpen = false;
    renderFilterCounts();
    renderRulesDrawer();
  }

  function openRecheckModal(triggerEl) {
    const modal = document.getElementById("recheck-modal");
    if (!modal) return;
    recheckModalTrigger = triggerEl || (typeof document !== "undefined" ? document.activeElement : null);
    recheckModalOpen = true;
    modal.className = "modal-backdrop show";
    const btn = document.getElementById("toggle-recheck-modal-btn");
    if (btn) btn.className = "btn active";
    const closeBtn = document.getElementById("close-recheck-modal-btn");
    if (closeBtn && typeof closeBtn.focus === "function") closeBtn.focus();
  }

  function closeRecheckModal(skipFocus) {
    const modal = document.getElementById("recheck-modal");
    const wasOpen = recheckModalOpen;
    recheckModalOpen = false;
    if (modal) modal.className = "modal-backdrop";
    const btn = document.getElementById("toggle-recheck-modal-btn");
    if (btn) btn.className = "btn";
    const trig = recheckModalTrigger;
    recheckModalTrigger = null;
    if (!skipFocus && wasOpen && trig && typeof trig.focus === "function") trig.focus();
  }

  function openCompileConfirmModal(blockBody, triggerEl) {
    const modal = document.getElementById("compile-confirm-modal");
    const summaryEl = document.getElementById("compile-confirm-summary");
    const listEl = document.getElementById("compile-confirm-ids");
    if (!modal || !summaryEl || !listEl) return;
    compileConfirmTrigger = triggerEl || (typeof document !== "undefined" ? document.activeElement : null) || document.getElementById("compile-gate");
    const errObj = (blockBody && blockBody.error) || {};
    const details = errObj.details || (blockBody && blockBody.data) || blockBody || {};
    const ids = Array.isArray(errObj.pendingCaseIds)
      ? errObj.pendingCaseIds
      : Array.isArray(details.pendingCaseIds)
        ? details.pendingCaseIds
        : (state && Array.isArray(state.cases) ? state.cases.filter(isBlockingPendingCase).map((c) => c.caseId) : []);
    const count = typeof errObj.pendingCount === "number"
      ? errObj.pendingCount
      : typeof details.pendingCount === "number"
        ? details.pendingCount
        : ids.length;
    summaryEl.textContent = "当前仍有 " + fmtNum(count) + " 项待裁决案卷未人工拍板。继续编译将仅按已批准/隔离规则生成闸门。";
    clearNode(listEl);
    for (const id of ids.slice(0, 12)) {
      listEl.appendChild(el("code", { className: "mono-tag", textContent: String(id) }));
    }
    compileConfirmOpen = true;
    modal.className = "modal-backdrop show";
    const cancelBtn = document.getElementById("compile-confirm-cancel");
    if (cancelBtn && typeof cancelBtn.focus === "function") cancelBtn.focus();
  }

  function closeCompileConfirmModal(skipReload) {
    const wasBlocked = compileBlockedByPending;
    compileBlockedByPending = false;
    const modal = document.getElementById("compile-confirm-modal");
    compileConfirmOpen = false;
    if (modal) modal.className = "modal-backdrop";
    const trig = compileConfirmTrigger;
    compileConfirmTrigger = null;
    if (trig && typeof trig.focus === "function") trig.focus();
    if (!skipReload && wasBlocked && state && state.hasSession !== false) {
      void loadState();
    }
  }

  function formatElapsedClock(ms) {
    const secs = Math.max(0, Math.floor((ms || 0) / 1000));
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
  }

  function formatNowClock() {
    const now = new Date();
    return String(now.getHours()).padStart(2, "0") + ":" +
      String(now.getMinutes()).padStart(2, "0") + ":" +
      String(now.getSeconds()).padStart(2, "0");
  }

  function diagnosticFromApiError(error) {
    if (!error || error.code !== "OUTBOUND_BLOCKED") return null;
    const details = error.detail && typeof error.detail === "object" && !Array.isArray(error.detail)
      ? error.detail
      : {};
    if (details.category !== "outbound_privacy") return null;
    const tableAlias = typeof details.tableAlias === "string" ? details.tableAlias : "";
    const sourceFile = typeof details.sourceFile === "string" ? details.sourceFile : "";
    const column = typeof details.column === "string" ? details.column : "";
    const kinds = Array.isArray(details.detectionKinds)
      ? details.detectionKinds.filter((item) => typeof item === "string")
      : [];
    const tableLabel = sourceFile
      ? sourceFile + (tableAlias ? "（" + tableAlias + "）" : "")
      : (tableAlias || "待发往模型的表格");
    const columnLabel = column ? "“" + column + "”列" : "输出内容";
    const kindLabel = kinds.length ? "，命中 " + Array.from(new Set(kinds)).join(" / ") : "";
    const message = "参照表 " + tableLabel + " 的" + columnLabel + "在脱敏后仍有敏感信息" + kindLabel + "。";
    return {
      schema: "dataclinic.studio.task-diagnostic/v1",
      code: "OUTBOUND_BLOCKED",
      category: "outbound_privacy",
      title: "出域隐私闸门已拦截",
      message,
      hint: "任务已按 fail-closed 策略停止，未向模型发送该内容。可改用“纯离线”，或先清理该列的姓名、手机号等自由文本后再重试。",
      details
    };
  }

  async function copyTaskDebugDetails() {
    let diagnostic = taskProgressView.diagnostic || null;
    try {
      const { body } = await apiJson("/api/debug/progress");
      if (body && body.ok && body.data && body.data.progress) {
        diagnostic = body.data.progress.diagnostic || diagnostic;
      }
    } catch {
      // Fall back to the diagnostic already received over SSE.
    }
    const text = JSON.stringify({
      taskId: taskProgressView.taskId,
      status: taskProgressView.status,
      stage: taskProgressView.stageLabel,
      detail: taskProgressView.detailLabel,
      diagnostic,
      logs: taskProgressView.logs
    }, null, 2);
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      showToast("调试详情已复制，可用于反馈与复现", "ok");
    } catch {
      showToast("调试详情复制失败，请使用 /api/debug/progress 接口", "bad");
    }
  }

  function isFullscreenProgressKind(kind) {
    return kind === "scan" || kind === "compile";
  }

  function renderGlobalProgress() {
    const bar = document.getElementById("global-progress-bar");
    if (!bar) return;
    const summary = document.getElementById("gp-summary-btn");
    const fullscreen = taskProgressView.visible && taskProgressView.active && isFullscreenProgressKind(taskProgressView.kind);
    const canCancelFullscreenTask = fullscreen && taskProgressView.kind === "scan";
    const compactDone = taskProgressView.visible && !taskProgressView.active && (taskProgressView.status === "done" || taskProgressView.status === "cancelled") && !gpLogsOpen;
    const enteredFullscreen = fullscreen && !gpWasFullscreen;
    if (enteredFullscreen) gpPreviousFocus = document.activeElement || null;
    if (fullscreen && gpFrozenElements.length === 0 && bar.parentElement) {
      gpFrozenElements = Array.from(bar.parentElement.children).filter((node) => node !== bar && !node.inert);
      for (const node of gpFrozenElements) node.inert = true;
    } else if (!fullscreen && gpFrozenElements.length) {
      for (const node of gpFrozenElements) node.inert = false;
      gpFrozenElements = [];
    }
    if (fullscreen) {
      bar.setAttribute("role", "dialog");
      bar.setAttribute("aria-modal", "true");
      bar.setAttribute("aria-label", taskProgressView.kind === "compile" ? "闸门编译进度" : "数据体检进度");
    }
    else { bar.removeAttribute("role"); bar.removeAttribute("aria-modal"); bar.removeAttribute("aria-label"); }
    if (summary) {
      summary.textContent = taskProgressView.stageLabel || "任务完成";
      summary.title = taskProgressView.detailLabel || summary.textContent;
      if (compactDone) summary.classList.remove("hidden");
      else summary.classList.add("hidden");
    }
    if (!taskProgressView.visible) {
      bar.className = "global-progress hidden";
      return;
    }
    const statusCls = taskProgressView.status === "error"
      ? " is-error"
      : taskProgressView.status === "done"
        ? " is-done"
        : "";
    bar.className = "global-progress" + statusCls + (fullscreen ? " is-task-fullscreen" : "") + (compactDone ? " hidden" : "");
    if (enteredFullscreen) {
      const focusTarget = canCancelFullscreenTask ? document.getElementById("gp-cancel-btn") : bar;
      if (focusTarget && typeof focusTarget.focus === "function") focusTarget.focus();
    } else if (!fullscreen && gpWasFullscreen && gpPreviousFocus && typeof gpPreviousFocus.focus === "function") {
      gpPreviousFocus.focus();
      gpPreviousFocus = null;
    }
    gpWasFullscreen = fullscreen;

    const dot = document.getElementById("gp-dot");
    if (dot) {
      dot.className = "gp-dot " + (taskProgressView.active ? "running" : (taskProgressView.status === "error" ? "error" : "done"));
    }
    const stageEl = document.getElementById("gp-stage");
    if (stageEl) {
      stageEl.textContent = taskProgressView.stageLabel || "处理中";
      stageEl.className = "pill " + (taskProgressView.status === "error" ? "bad" : taskProgressView.status === "done" ? "ok" : "accent");
    }
    const headingTitle = document.getElementById("gp-heading-title");
    const headingDesc = document.getElementById("gp-heading-desc");
    const compiling = taskProgressView.kind === "compile";
    if (headingTitle) headingTitle.textContent = compiling ? "正在重新编译可信闸门" : "正在进行数据体检";
    if (headingDesc) {
      headingDesc.textContent = compiling
        ? "执行守恒试算、刷新只读视图并生成新的验真凭单"
        : "逐步诊断并生成结果，可随时取消";
    }
    const logHeadingLabel = document.getElementById("gp-log-heading-label");
    const logHeadingHint = document.getElementById("gp-log-heading-hint");
    if (logHeadingLabel) logHeadingLabel.textContent = compiling ? "编译实时日志" : "体检实时日志";
    if (logHeadingHint) {
      logHeadingHint.textContent = compiling
        ? "守恒试算、容器写入与交付刷新将在这里逐步显示"
        : "最新进展将持续显示在下方";
    }
    const detailEl = document.getElementById("gp-detail");
    if (detailEl) {
      const stepText = taskProgressView.active && taskProgressView.stepTotal > 0
        ? "步骤 " + Math.max(1, taskProgressView.stepIndex || 1) + "/" + taskProgressView.stepTotal + " · "
        : "";
      detailEl.textContent = stepText + (taskProgressView.detailLabel || "");
    }

    const pct = Math.max(0, Math.min(100, Math.round(taskProgressView.percent || 0)));
    const trackWrap = document.getElementById("gp-track-wrap");
    if (trackWrap) trackWrap.setAttribute("aria-valuenow", String(pct));
    const fillEl = document.getElementById("gp-fill");
    if (fillEl && fillEl.style) fillEl.style.width = pct + "%";
    const pctEl = document.getElementById("gp-pct");
    if (pctEl) pctEl.textContent = pct + "%";

    const liveElapsed = taskProgressView.active && taskProgressView.startedAtMs > 0
      ? Math.max(taskProgressView.elapsedMs || 0, Date.now() - taskProgressView.startedAtMs)
      : (taskProgressView.elapsedMs || 0);
    const elapsedEl = document.getElementById("gp-elapsed");
    if (elapsedEl) elapsedEl.textContent = formatElapsedClock(liveElapsed);

    const logBtn = document.getElementById("gp-toggle-logs-btn");
    const logs = Array.isArray(taskProgressView.logs) ? taskProgressView.logs : [];
    if (logBtn) {
      logBtn.textContent = "日志 (" + logs.length + ")";
      logBtn.setAttribute("aria-expanded", gpLogsOpen ? "true" : "false");
    }
    const closeBtn = document.getElementById("gp-close-btn");
    if (closeBtn) {
      if (taskProgressView.active) closeBtn.classList.add("hidden");
      else closeBtn.classList.remove("hidden");
    }
    const debugBtn = document.getElementById("gp-debug-btn");
    if (debugBtn) {
      if (taskProgressView.diagnostic) {
        debugBtn.classList.remove("hidden");
        debugBtn.title = taskProgressView.diagnostic.hint || "复制任务诊断与日志";
      } else {
        debugBtn.classList.add("hidden");
        debugBtn.removeAttribute("title");
      }
    }
    const cancelBtn = document.getElementById("gp-cancel-btn");
    if (cancelBtn) {
      if (canCancelFullscreenTask) cancelBtn.classList.remove("hidden");
      else cancelBtn.classList.add("hidden");
      cancelBtn.disabled = taskProgressView.cancelRequested;
      cancelBtn.textContent = taskProgressView.cancelRequested ? "正在取消…" : "取消体检";
    }
    const logsBox = document.getElementById("gp-logs");
    if (logsBox) {
      const showLogs = fullscreen || gpLogsOpen;
      const stayAtEnd = logsBox.scrollTop + logsBox.clientHeight >= logsBox.scrollHeight - 30;
      logsBox.className = showLogs ? "gp-logs" : "gp-logs hidden";
      const keys = logs.map((entry) => JSON.stringify([entry.seq, entry.time, entry.message]));
      const canAppend = gpRenderedTaskId === taskProgressView.taskId &&
        gpRenderedLogKeys.length <= keys.length &&
        gpRenderedLogKeys.every((key, index) => key === keys[index]);
      if (!canAppend) clearNode(logsBox);
      for (const entry of logs.slice(canAppend ? gpRenderedLogKeys.length : 0)) {
        logsBox.appendChild(el("div", { className: "gp-log-line" }, [
          el("span", { className: "gp-log-time", textContent: entry.time || "" }),
          el("span", { textContent: entry.message || "" })
        ]));
      }
      gpRenderedLogKeys = keys;
      gpRenderedTaskId = taskProgressView.taskId;
      if (showLogs && (stayAtEnd || !logsBox.scrollTop) && typeof logsBox.scrollHeight === "number") {
        logsBox.scrollTop = logsBox.scrollHeight;
      }
    }
  }

  function stopProgressTimers() {
    if (gpClockTimer !== null && typeof clearInterval === "function") {
      clearInterval(gpClockTimer);
    }
    gpClockTimer = null;
    gpTickCount = 0;
  }

  async function pollServerProgressOnce() {
    if (gpPollInFlight) return;
    gpPollInFlight = true;
    try {
      const { body } = await apiJson("/api/progress");
      if (body && body.ok && body.data && (body.data.status !== "idle")) {
        applyServerProgress(body.data);
      }
    } catch {
      // Ignore transient poll errors
    } finally {
      gpPollInFlight = false;
    }
  }

  function ensureProgressTimers() {
    if (!taskProgressView.active) {
      stopProgressTimers();
      return;
    }
    if (gpClockTimer !== null || typeof setInterval !== "function") return;
    gpClockTimer = setInterval(() => {
      if (!taskProgressView.active) {
        stopProgressTimers();
        return;
      }
      gpTickCount += 1;
      const elapsedEl = document.getElementById("gp-elapsed");
      if (elapsedEl && taskProgressView.startedAtMs > 0) {
        elapsedEl.textContent = formatElapsedClock(Date.now() - taskProgressView.startedAtMs);
      }
      if (gpTickCount % 2 === 0) {
        void pollServerProgressOnce();
      }
    }, 1000);
  }

  function startClientProgress(stageLabel, detailLabel, initialPct, kind) {
    taskProgressView.visible = true;
    taskProgressView.active = true;
    taskProgressView.taskId = null;
    taskProgressView.kind = kind || null;
    taskProgressView.expectedKind = kind || null;
    taskProgressView.cancelRequested = false;
    taskProgressView.cancelInFlight = false;
    taskProgressView.awaitingServerTask = isFullscreenProgressKind(kind);
    taskProgressView.status = "running";
    taskProgressView.stepIndex = 1;
    taskProgressView.stepTotal = kind === "compile" ? 4 : 0;
    taskProgressView.percent = typeof initialPct === "number" ? initialPct : 5;
    taskProgressView.stageLabel = stageLabel || "准备执行";
    taskProgressView.detailLabel = detailLabel || "";
    taskProgressView.diagnostic = null;
    taskProgressView.startedAtMs = Date.now();
    taskProgressView.elapsedMs = 0;
    taskProgressView.logs = [{
      seq: 1,
      time: formatNowClock(),
      message: (stageLabel ? stageLabel + "：" : "") + (detailLabel || "")
    }];
    renderGlobalProgress();
    ensureProgressTimers();
  }

  function stepClientProgress(stageLabel, detailLabel, percent, logMessage) {
    if (!taskProgressView.visible) startClientProgress(stageLabel, detailLabel, percent);
    taskProgressView.active = true;
    taskProgressView.status = "running";
    if (stageLabel) taskProgressView.stageLabel = stageLabel;
    if (detailLabel) taskProgressView.detailLabel = detailLabel;
    if (typeof percent === "number") taskProgressView.percent = percent;
    if (logMessage) {
      taskProgressView.logs.push({
        seq: taskProgressView.logs.length + 1,
        time: formatNowClock(),
        message: logMessage
      });
      if (taskProgressView.logs.length > 40) taskProgressView.logs.shift();
    }
    renderGlobalProgress();
    ensureProgressTimers();
  }

  function finishClientProgress(stageLabel, detailLabel) {
    taskProgressView.visible = true;
    taskProgressView.active = false;
    taskProgressView.status = "done";
    taskProgressView.expectedKind = null;
    taskProgressView.percent = 100;
    taskProgressView.stepIndex = taskProgressView.stepTotal || 1;
    if (stageLabel) taskProgressView.stageLabel = stageLabel;
    if (detailLabel) taskProgressView.detailLabel = detailLabel;
    taskProgressView.diagnostic = null;
    if (taskProgressView.startedAtMs > 0) {
      taskProgressView.elapsedMs = Math.max(taskProgressView.elapsedMs || 0, Date.now() - taskProgressView.startedAtMs);
    }
    stopProgressTimers();
    renderGlobalProgress();
  }

  function failClientProgress(message, diagnostic) {
    taskProgressView.visible = true;
    taskProgressView.active = false;
    taskProgressView.status = "error";
    taskProgressView.expectedKind = null;
    taskProgressView.stageLabel = "执行中断";
    taskProgressView.detailLabel = message || "任务未能完成";
    if (diagnostic) taskProgressView.diagnostic = diagnostic;
    if (taskProgressView.startedAtMs > 0) {
      taskProgressView.elapsedMs = Math.max(taskProgressView.elapsedMs || 0, Date.now() - taskProgressView.startedAtMs);
    }
    gpLogsOpen = true;
    const failLine = "失败：" + taskProgressView.detailLabel;
    if (!taskProgressView.logs.some((entry) => entry.message === failLine)) {
      taskProgressView.logs.push({
        seq: taskProgressView.logs.length + 1,
        time: formatNowClock(),
        message: failLine
      });
    }
    stopProgressTimers();
    renderGlobalProgress();
  }

  function applyServerProgress(payload) {
    if (!payload || payload.status === "idle") return;
    if (taskProgressView.awaitingServerTask) {
      const started = payload.startedAt ? Date.parse(payload.startedAt) : 0;
      if (
        payload.kind !== taskProgressView.expectedKind ||
        (started && started < taskProgressView.startedAtMs)
      ) return;
      taskProgressView.awaitingServerTask = false;
    }
    taskProgressView.visible = true;
    taskProgressView.active = Boolean(payload.active);
    taskProgressView.taskId = payload.taskId || taskProgressView.taskId;
    taskProgressView.kind = payload.kind || taskProgressView.kind;
    taskProgressView.expectedKind = null;
    taskProgressView.status = payload.status || "running";
    taskProgressView.stepIndex = typeof payload.stepIndex === "number" ? payload.stepIndex : taskProgressView.stepIndex;
    taskProgressView.stepTotal = typeof payload.stepTotal === "number" ? payload.stepTotal : taskProgressView.stepTotal;
    taskProgressView.percent = typeof payload.percent === "number" ? payload.percent : taskProgressView.percent;
    taskProgressView.stageLabel = payload.stageLabel || taskProgressView.stageLabel;
    taskProgressView.detailLabel = payload.detailLabel || "";
    taskProgressView.diagnostic = payload.diagnostic || null;
    taskProgressView.elapsedMs = typeof payload.elapsedMs === "number" ? payload.elapsedMs : 0;
    if (taskProgressView.active) {
      taskProgressView.startedAtMs = Date.now() - taskProgressView.elapsedMs;
    }
    if (Array.isArray(payload.logs)) {
      taskProgressView.logs = payload.logs;
    }
    renderGlobalProgress();
    if (taskProgressView.active && taskProgressView.kind === "scan" && taskProgressView.cancelRequested && taskProgressView.taskId) {
      void sendProgressCancel();
    }
    if (taskProgressView.active) ensureProgressTimers();
    else stopProgressTimers();
  }

  async function sendProgressCancel() {
    if (taskProgressView.cancelInFlight || !taskProgressView.taskId) return;
    taskProgressView.cancelInFlight = true;
    try {
      const { status } = await apiJson("/api/progress/cancel", {
        method: "POST", body: JSON.stringify({ taskId: taskProgressView.taskId })
      });
      if (status !== 202) await pollServerProgressOnce();
    } catch {
      taskProgressView.cancelRequested = false;
      showToast("取消请求未送达，请重试", "bad");
    } finally {
      taskProgressView.cancelInFlight = false;
      renderGlobalProgress();
    }
  }

  function cancelScan() {
    if (!taskProgressView.active || taskProgressView.kind !== "scan" || taskProgressView.cancelRequested) return;
    taskProgressView.cancelRequested = true;
    taskProgressView.detailLabel = "正在请求停止体检…";
    renderGlobalProgress();
    if (taskProgressView.taskId) void sendProgressCancel();
  }

  function handleCancelledOpen(body) {
    if (!body || !body.error || body.error.code !== "TASK_CANCELLED") return false;
    taskProgressView.visible = true;
    taskProgressView.active = false;
    taskProgressView.status = "cancelled";
    taskProgressView.expectedKind = null;
    taskProgressView.stageLabel = "体检已取消";
    taskProgressView.detailLabel = "已停止任务，原有工作区保持可用";
    gpLogsOpen = false;
    stopProgressTimers();
    renderGlobalProgress();
    showToast("体检已取消", "ok");
    return true;
  }

  function closeGlobalProgress() {
    if (taskProgressView.active) return;
    taskProgressView.visible = false;
    gpLogsOpen = false;
    renderGlobalProgress();
  }

  async function apiJson(url, options) {
    const isSessionScoped =
      typeof url === "string" &&
      !url.startsWith("/api/state") &&
      !url.startsWith("/api/runs") &&
      !url.startsWith("/api/demo-presets") &&
      !url.startsWith("/api/sources/") &&
      url !== "/api/session/open";
    const sessionHeaders =
      isSessionScoped && state && state.hasSession
        ? {
            ...(state.sessionId ? { "X-Studio-Session-Id": state.sessionId } : {}),
            ...(state.runId ? { "X-Studio-Run-Id": state.runId } : {})
          }
        : {};
    const headers = {
      "Content-Type": "application/json",
      "X-Studio-Token": SESSION_TOKEN,
      ...sessionHeaders,
      ...(options && options.headers ? options.headers : {})
    };
    const res = await fetch(url, { ...options, headers });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = { ok: false, error: { code: "SCHEMA_INVALID", message: "HTTP " + res.status } };
    }
    return { status: res.status, body };
  }

  async function saveBlobForDownload(blob, filename) {
    const safeName = filename || "dataclinic-artifact";
    if (typeof window.__dataclinicSaveBlob === "function") {
      const result = await window.__dataclinicSaveBlob(blob, safeName);
      if (result && result.status === "error") {
        throw new Error(result.error || "保存文件失败");
      }
      return result || { status: "saved", filename: safeName };
    }
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = safeName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);
    return { status: "triggered", filename: safeName };
  }

  async function downloadAuthedArtifact(downloadUrl, filename) {
    if (!downloadUrl) return;
    const reqGen = sessionGen;
    const headers = {
      "X-Studio-Token": SESSION_TOKEN,
      ...(state && state.hasSession && state.sessionId ? { "X-Studio-Session-Id": state.sessionId } : {}),
      ...(state && state.hasSession && state.runId ? { "X-Studio-Run-Id": state.runId } : {})
    };
    const res = await fetch(downloadUrl, { headers });
    if (reqGen !== sessionGen) return;
    if (!res.ok) {
      const err = await res.json().catch(() => null);
      throw new Error((err && err.error && err.error.message) || ("下载失败 (" + res.status + ")"));
    }
    const blob = await res.blob();
    if (reqGen !== sessionGen) return;
    return saveBlobForDownload(blob, filename);
  }

  async function fetchDemoPresets(force) {
    const reqGen = sessionGen;
    const reqKey = activeSessionKey;
    if (!force && demoPresetsCache.loadedForKey === reqKey) return;
    if (demoPresetsCache.inFlightGen === reqGen && !force) return;
    demoPresetsCache.inFlightGen = reqGen;
    try {
      const { status, body } = await apiJson("/api/demo-presets");
      if (reqGen !== sessionGen) return;
      if (status !== 200 || !body || !body.ok) {
        demoPresetsCache.loadedForKey = reqKey;
        return;
      }
      const d = body.data || body;
      demoPresetsCache.datasets = Array.isArray(d.datasets) ? d.datasets : (Array.isArray(d.demos) ? d.demos : (Array.isArray(d.presets) ? d.presets : []));
      demoPresetsCache.sqlProbes = Array.isArray(d.sqlProbes) ? d.sqlProbes : (Array.isArray(d.probes) ? d.probes : (Array.isArray(d.probePresets) ? d.probePresets : []));
      demoPresetsCache.loadedForKey = reqKey;
      renderActiveLauncher();
      renderProbePresets();
      renderRecheckPresets();
    } catch {
      if (reqGen === sessionGen) demoPresetsCache.loadedForKey = reqKey;
    } finally {
      if (demoPresetsCache.inFlightGen === reqGen) demoPresetsCache.inFlightGen = -1;
    }
  }

  function selectedMcpFormat() {
    const formats = Array.isArray(mcpPreviewCache.formats) ? mcpPreviewCache.formats : [];
    return formats.find((item) => item && item.id === mcpPreviewCache.selectedFormatId) || formats[0] || null;
  }

  function renderMcpPreview() {
    const pre = document.getElementById("mcp-preview-code");
    const hint = document.getElementById("mcp-format-hint");
    const select = document.getElementById("mcp-format-select");
    const format = selectedMcpFormat();
    if (!format) {
      if (pre) pre.textContent = "暂无可执行 MCP 配置。请先完成编译，再刷新当前页面。";
      if (hint) hint.textContent = "完成“裁决与编译”后，可选择目标客户端格式。";
      return;
    }
    mcpPreviewCache.selectedFormatId = format.id;
    if (select) select.value = format.id;
    if (pre) pre.textContent = format.content;
    if (hint) hint.textContent = format.hint || "复制后按目标客户端的配置位置使用。";
  }

  async function loadMcpPreviewBestEffort() {
    if (!state || !state.hasSession) return;
    const reqGen = sessionGen;
    if (mcpPreviewCache.loadedForGen === reqGen) return;
    mcpPreviewCache.loadedForGen = reqGen;
    const pre = document.getElementById("mcp-preview-code");
    try {
      const { status, body } = await apiJson("/api/mcp-config?format=ready");
      if (reqGen !== sessionGen) return;
      if (status === 200 && body && body.ok && body.data && body.data.snippet) {
        mcpPreviewCache.snippet = body.data.snippet;
        const apiFormats = Array.isArray(body.data.formats)
          ? body.data.formats.filter((item) => (
              item &&
              typeof item.id === "string" &&
              typeof item.label === "string" &&
              typeof item.content === "string"
            ))
          : [];
        if (apiFormats.length) {
          mcpPreviewCache.formats = apiFormats;
          if (!apiFormats.some((item) => item.id === mcpPreviewCache.selectedFormatId)) {
            mcpPreviewCache.selectedFormatId = apiFormats.some((item) => item.id === "cherry-studio")
              ? "cherry-studio"
              : apiFormats[0].id;
          }
        } else {
          const entry = Object.entries(body.data.snippet.mcpServers || {})[0];
          mcpPreviewCache.formats = entry
            ? [{
                id: "claude-cursor-windsurf",
                label: "通用 mcpServers JSON",
                hint: "当前服务端未返回平台清单，已回退为标准 mcpServers JSON。",
                content: JSON.stringify(body.data.snippet, null, 2),
              }]
            : [];
          mcpPreviewCache.selectedFormatId = "claude-cursor-windsurf";
        }
        renderMcpPreview();
        return;
      }
      mcpPreviewCache.snippet = null;
      mcpPreviewCache.formats = [];
      if (pre) {
        pre.textContent = status === 409
          ? "当前闸门尚未编译。完成“裁决与编译”后，这里会显示可直接粘贴的绝对路径配置。"
          : "无法读取当前 MCP 配置，请刷新后重试。";
      }
    } catch {
      mcpPreviewCache.snippet = null;
      mcpPreviewCache.formats = [];
      if (pre) pre.textContent = "无法读取当前 MCP 配置，请刷新后重试。";
    }
  }

  async function loadEvidenceFor(caseId) {
    if (!caseId) return;
    const reqGen = sessionGen;
    try {
      const { body } = await apiJson("/api/cases/" + encodeURIComponent(caseId) + "/evidence");
      if (reqGen !== sessionGen) return;
      if (body && body.ok && body.data && body.data.view) {
        evidenceCache.set(caseId, body.data.view);
        if (activeCase() && activeCase().caseId === caseId) {
          renderDetail();
        }
      }
    } catch {
      // Ignore transient load error
    }
  }

  async function loadRawEvidenceFor(caseId) {
    if (!caseId) return;
    const reqGen = sessionGen;
    rawEvidenceLoading = true;
    try {
      const { status, body } = await apiJson("/api/cases/" + encodeURIComponent(caseId) + "/evidence?revealRaw=1");
      if (reqGen !== sessionGen) return;
      rawEvidenceLoading = false;
      if (status < 200 || status >= 300 || !body || !body.ok || !body.data || !body.data.view) {
        revealRawEvidence = false;
        rawEvidenceCache.clear();
        showToast((body && body.error && body.error.message) || "仅本机回环模式支持查看未脱敏原值", "bad");
        renderDetail();
        return;
      }
      rawEvidenceCache.set(caseId, body.data.view);
      if (activeCase() && activeCase().caseId === caseId) {
        renderDetail();
      }
    } catch {
      if (reqGen !== sessionGen) return;
      rawEvidenceLoading = false;
      revealRawEvidence = false;
      rawEvidenceCache.clear();
      showToast("加载未脱敏原值失败", "bad");
      renderDetail();
    }
  }

  function toggleRawEvidenceReveal(caseId) {
    if (revealRawEvidence) {
      revealRawEvidence = false;
      rawEvidenceLoading = false;
      rawEvidenceCache.clear();
      renderDetail();
      return;
    }
    revealRawEvidence = true;
    if (caseId && !rawEvidenceCache.has(caseId)) {
      renderDetail();
      void loadRawEvidenceFor(caseId);
    } else {
      renderDetail();
    }
  }

  async function runVerify(showFeedback) {
    const reqGen = sessionGen;
    try {
      const { body } = await apiJson("/api/verify");
      if (reqGen !== sessionGen) return;
      if (body && body.ok) {
        lastVerify = body;
        renderVerifySection(body);
        if (showFeedback) {
          if (body.gate && body.gate.available) {
            if (body.gate.allChecksPassed === true) {
              showToast("独立验真全部通过 (6/6)", "ok");
            } else if (body.gate.ok === true) {
              showToast("容器验真通过，但缺失编译凭单 (gate_receipt.json)", "bad");
            } else {
              showToast("独立验真失败：" + (body.gate.code || "CHAIN_BROKEN"), "bad");
            }
          } else {
            showToast(body.valid ? "会话审计链完整（尚未编译闸门）" : "会话尚无完整审计链", body.valid ? "ok" : "bad");
          }
        }
      }
    } catch {
      if (reqGen === sessionGen && showFeedback) showToast("验真请求失败", "bad");
    }
  }

  async function toggleOutboundDrawer() {
    outboundOpen = !outboundOpen;
    if (!outboundOpen) {
      renderOutboundDrawer(null);
      return;
    }
    const reqGen = sessionGen;
    try {
      const { body } = await apiJson("/api/outbound");
      if (reqGen !== sessionGen) return;
      renderOutboundDrawer(body);
    } catch {
      if (reqGen === sessionGen) showToast("读取出域审计失败", "bad");
    }
  }

  async function runNerSandbox(useActiveSample) {
    const input = document.getElementById("ner-sandbox-input");
    const runBtn = document.getElementById("ner-sandbox-run");
    const activeBtn = document.getElementById("ner-sandbox-active-table");
    const payload = useActiveSample ? { useActiveTableSample: true } : { text: input ? input.value.trim() : "" };
    if (!useActiveSample && !payload.text) {
      showToast("请输入待扫描文本", "bad");
      if (input) input.focus();
      return;
    }
    const reqGen = sessionGen;
    if (runBtn) runBtn.disabled = true;
    if (activeBtn) activeBtn.disabled = true;
    try {
      const { body } = await apiJson("/api/privacy/ner-sandbox", {
        method: "POST",
        body: JSON.stringify(payload)
      });
      if (reqGen !== sessionGen) return;
      renderNerSandboxResult(body);
    } catch {
      if (reqGen === sessionGen) renderNerSandboxResult({ ok: false, error: { message: "本地脱敏扫描请求失败" } });
    } finally {
      if (runBtn) runBtn.disabled = false;
      if (activeBtn) activeBtn.disabled = false;
    }
  }

  async function runTamperDrill() {
    const btn = document.getElementById("tamper-drill-btn");
    const reqGen = sessionGen;
    if (btn) { btn.disabled = true; btn.textContent = "检测运行中…"; }
    try {
      const { body } = await apiJson("/api/tamper-drill", {
        method: "POST",
        body: JSON.stringify({})
      });
      if (reqGen !== sessionGen) return;
      renderTamperDrillResult(body);
      if (body && body.ok) {
        const d = body.data || body;
        const okDrill = evaluateTamperDrillPass(d, Array.isArray(d.steps) ? d.steps : []);
        showToast(okDrill ? "副本篡改检测通过" : "副本篡改检测未通过", okDrill ? "ok" : "bad");
      }
    } catch {
      if (reqGen === sessionGen) renderTamperDrillResult({ ok: false, error: { message: "篡改检测请求失败" } });
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = "运行篡改检测"; }
    }
  }

  async function runBatchRecheck(explicitTargetPath) {
    const sheetBtn = document.getElementById("batch-recheck-btn");
    const crossBtn = document.getElementById("cross-period-recheck-btn");
    const isCrossPeriod = typeof explicitTargetPath === "string";
    const reqGen = sessionGen;
    if (isCrossPeriod) {
      const trimmed = explicitTargetPath.trim();
      if (!trimmed) {
        showToast("请选择或输入下期数据文件路径", "bad");
        return;
      }
      if (crossBtn) { crossBtn.disabled = true; crossBtn.textContent = "离线复诊中…"; }
      startClientProgress("跨期离线复诊", "正在加载对照文件并执行离线规则回测…", 15);
      try {
        const { body } = await apiJson("/api/batch-recheck", {
          method: "POST",
          body: JSON.stringify({ targetPath: trimmed })
        });
        if (reqGen !== sessionGen) return;
        renderBatchRecheckResult(body);
        if (body && body.ok) {
          finishClientProgress("复诊完成", "规则跨期离线复诊完成");
          showToast("规则跨期离线复诊完成", "ok");
        } else {
          failClientProgress((body && body.error && body.error.message) || "跨期离线复诊失败");
        }
      } catch {
        failClientProgress("跨期离线复诊请求失败");
        if (reqGen === sessionGen) renderBatchRecheckResult({ ok: false, error: { message: "跨期离线复诊请求失败" } });
      } finally {
        if (crossBtn) { crossBtn.disabled = false; crossBtn.textContent = "规则跨期离线复诊"; }
      }
      return;
    }
    if (sheetBtn) { sheetBtn.disabled = true; sheetBtn.textContent = "批量复检中…"; }
    startClientProgress("批量复检工作表", "正在无外联校验所有关联工作表…", 15);
    try {
      const { body } = await apiJson("/api/batch-recheck", {
        method: "POST",
        body: JSON.stringify({})
      });
      if (reqGen !== sessionGen) return;
      renderBatchRecheckResult(body);
      if (body && body.ok) {
        finishClientProgress("复检完成", "批量工作表复检完成");
        showToast("批量复检完成", "ok");
      } else {
        failClientProgress((body && body.error && body.error.message) || "批量复检失败");
      }
    } catch {
      failClientProgress("批量复检请求失败");
      if (reqGen === sessionGen) renderBatchRecheckResult({ ok: false, error: { message: "批量复检请求失败" } });
    } finally {
      if (sheetBtn) { sheetBtn.disabled = false; sheetBtn.textContent = "批量复检工作表"; }
    }
  }

  async function compileGate(allowPending, triggerEl) {
    if (compileInFlight) return;
    compileInFlight = true;
    const reqGen = sessionGen;
    const compileBtn = document.getElementById("compile-gate");
    const proceedBtn = document.getElementById("compile-confirm-proceed");
    if (compileBtn) {
      compileBtn.disabled = true;
      compileBtn.textContent = "编译中…";
    }
    if (proceedBtn) {
      proceedBtn.disabled = true;
      if (allowPending) proceedBtn.textContent = "编译中…";
    }
    startClientProgress("锁定当前会话", "正在核对源表哈希、案卷版本与编译策略…", 8, "compile");
    try {
      const { status, body } = await apiJson("/api/compile", {
        method: "POST",
        body: JSON.stringify(allowPending ? { allowPending: true } : {})
      });
      if (reqGen !== sessionGen) return;
      const errCode = (body && body.error && body.error.code) || (body && body.code) || "";
      if (!body || !body.ok) {
        if (status === 409 && errCode === "PENDING_CASES_BLOCK" && !allowPending) {
          compileBlockedByPending = true;
          finishClientProgress("待确认继续编译", "尚有待裁决案卷，请在弹窗确认");
          openCompileConfirmModal(body, triggerEl || compileBtn);
          return;
        }
        if (errCode === "SOURCE_HASH_DRIFT") {
          failClientProgress((body && body.error && body.error.message) || "源文件已变更");
          showAlertBanner("SOURCE_HASH_DRIFT · " + ((body && body.error && body.error.message) || "源文件已变更"));
          return;
        }
        throw new Error((body && body.error && body.error.message) || "编译失败");
      }
      closeCompileConfirmModal(true);
      stepClientProgress(
        "刷新交付视图",
        "闸门与审计凭单已写入，正在刷新案卷和交付状态…",
        94,
        "编译产物已生成，开始刷新第 3 步交付视图",
      );
      await loadState();
      if (reqGen !== sessionGen) return;
      finishClientProgress("闸门编译完成", "交付状态已刷新，正在进入查询与交付");
      showToast("闸门已重新编译，已进入查询与交付", "ok");
      switchDeliveryPane("sql");
      switchTab("delivery");
    } catch (err) {
      failClientProgress((err && err.message) || "编译失败");
      if (reqGen === sessionGen) showToast((err && err.message) || "编译失败", "bad");
    } finally {
      compileInFlight = false;
      if (compileBtn) {
        compileBtn.disabled = false;
        compileBtn.textContent = "重新编译闸门";
      }
      if (proceedBtn) {
        proceedBtn.disabled = false;
        proceedBtn.textContent = "确认含待裁决继续编译";
      }
    }
  }

  async function exportDelivery(format) {
    const reqGen = sessionGen;
    const activeButtonId =
      format === "xlsx"
        ? "export-delivery-xlsx"
        : format === "csv"
          ? "export-delivery-csv"
          : "export-delivery-bundle";
    setExportControlsBusy(true, activeButtonId);
    try {
      const { status, body } = await apiJson("/api/export-delivery", {
        method: "POST",
        body: JSON.stringify({ format })
      });
      if (reqGen !== sessionGen) return;
      if ((status === 404 || status === 400) && format === "replay") {
        await exportReplay();
        return;
      }
      if (!body || !body.ok) {
        showToast((body && body.error && body.error.message) || "导出交付物失败", "bad");
        return;
      }
      const d = body.data || body;
      if (d.purificationManifest && typeof d.purificationManifest === "object") {
        lastPurificationManifest = d.purificationManifest;
        renderStaticPurificationChecklist();
      }
      const rawArtifacts = Array.isArray(d.files)
        ? d.files
        : Array.isArray(d.artifacts)
          ? d.artifacts
          : Array.isArray(d.downloads)
            ? d.downloads
            : (d.downloadUrl ? [{ kind: format, fileName: d.fileName || d.filename || ("delivery." + format), downloadUrl: d.downloadUrl, sizeBytes: d.sizeBytes }] : []);
      const normalized = rawArtifacts
        .map((a) => {
          const fallbackExt = a.kind === "xlsx" ? ".xlsx" : a.kind === "csv" ? ".csv" : a.kind === "replay" ? ".html" : "";
          const resolvedName = a.fileName || a.filename || a.name || ("dataclinic-artifact" + fallbackExt);
          return {
            kind: a.kind || "",
            fileName: resolvedName,
            filename: resolvedName,
            downloadUrl: a.downloadUrl || a.url || "",
            sizeBytes: typeof a.sizeBytes === "number" ? a.sizeBytes : (typeof a.bytes === "number" ? a.bytes : undefined)
          };
        })
        .filter((a) => Boolean(a.downloadUrl));

      if (!normalized.length) {
        showToast("已生成交付物，但未返回下载地址", "warn");
        return;
      }
      lastDeliveryArtifacts = normalized;
      renderDeliveryArtifacts();
      let cancelled = 0;
      for (const art of normalized) {
        if (reqGen !== sessionGen) return;
        const saved = await downloadAuthedArtifact(art.downloadUrl, art.fileName);
        if (saved && saved.status === "cancelled") cancelled += 1;
      }
      if (reqGen === sessionGen) {
        if (cancelled === normalized.length) {
          showToast("已取消保存交付物", "warn");
        } else if (cancelled > 0) {
          showToast("已保存 " + (normalized.length - cancelled) + " 份，取消 " + cancelled + " 份", "warn");
        } else {
          showToast("已安全保存 " + normalized.length + " 份交付物", "ok");
        }
      }
    } catch (err) {
      if (reqGen === sessionGen) showToast((err && err.message) || "导出交付物失败", "bad");
    } finally {
      if (reqGen === sessionGen) setExportControlsBusy(false);
    }
  }

  function setExportControlsBusy(busy, activeButtonId) {
    const controls = [
      ["export-delivery-bundle", "完整交付包"],
      ["export-delivery-xlsx", "XLSX"],
      ["export-delivery-csv", "CSV"],
      ["export-replay", "导出离线校验 Replay"]
    ];
    for (const [id, label] of controls) {
      const button = document.getElementById(id);
      if (!button) continue;
      button.disabled = Boolean(busy);
      button.setAttribute("aria-busy", busy && id === activeButtonId ? "true" : "false");
      button.textContent = busy && id === activeButtonId ? "正在生成…" : label;
    }
  }

  async function copyMcpSnippet(format) {
    const fmt = format === "sanitized" ? "sanitized" : "ready";
    const requestedFormatId = mcpPreviewCache.selectedFormatId;
    try {
      const { body } = await apiJson("/api/mcp-config?format=" + encodeURIComponent(fmt));
      if (!body || !body.ok || !body.data || !body.data.snippet) {
        showToast((body && body.error && body.error.message) || "暂无可复制配置", "bad");
        return;
      }
      const formats = fmt === "ready" && Array.isArray(body.data.formats) ? body.data.formats : [];
      const selected = formats.find((item) => item && item.id === requestedFormatId)
        || formats.find((item) => item && item.id === "cherry-studio")
        || formats[0]
        || null;
      const text = selected && typeof selected.content === "string"
        ? selected.content
        : JSON.stringify(body.data.snippet, null, 2);
      if (fmt === "ready" && /<DATACLINIC_ROOT>|<GATE_DB>/.test(text)) {
        showToast("配置仍含占位符，已阻止复制", "bad");
        return;
      }
      const mcpPre = document.getElementById("mcp-preview-code");
      if (mcpPre) mcpPre.textContent = text;
      const mcpFormatHint = document.getElementById("mcp-format-hint");
      if (mcpFormatHint && selected && selected.hint) mcpFormatHint.textContent = selected.hint;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      showToast(
        fmt === "ready"
          ? "已复制 " + ((selected && selected.label) || "通用 MCP") + " 配置；MCP 由 AI 客户端拉起和关闭"
          : "已复制脱敏占位模板（不能直接运行）",
        "ok"
      );
    } catch {
      showToast("复制失败，请检查剪贴板权限", "bad");
    }
  }

  function resetLauncherSelection() {
    launcherState.sourceMode = null;
    launcherState.runId = null;
    launcherState.localPaths = [];
    launcherState.uploadedTables = [];
    launcherState.referenceFiles = [];
    launcherState.referencePaths = [];
    launcherState.refPathDraft = "";
    launcherState.filename = null;
    launcherState.format = null;
    launcherState.sizeBytes = null;
    launcherState.sheets = [];
    launcherState.selectedSheet = "";
    launcherState.error = "";
    launcherState.errorSource = null;
  }

  function switchLauncherSource(nextTab) {
    if (launcherState.busy || !["upload", "path"].includes(nextTab) || nextTab === launcherState.sourceTab) return;
    const draft = {};
    for (const key of LAUNCHER_DRAFT_KEYS) draft[key] = launcherState[key];
    launcherDrafts[launcherState.sourceTab] = draft;
    resetLauncherSelection();
    launcherState.localPath = "";
    if (launcherDrafts[nextTab]) Object.assign(launcherState, launcherDrafts[nextTab]);
    launcherState.sourceTab = nextTab;
    renderActiveLauncher();
    const tab = document.getElementById("launcher-tab-" + nextTab);
    if (tab && typeof tab.focus === "function") tab.focus();
  }

  function applyLauncherPathInput(st, nextPath) {
    const hasUploads = Array.isArray(st.uploadedTables) && st.uploadedTables.length > 0;
    const hadSelection = Boolean(st.sourceMode || st.runId || st.filename || (st.sheets && st.sheets.length) || hasUploads);
    st.localPath = String(nextPath == null ? "" : nextPath);
    st.sourceMode = null;
    st.runId = null;
    st.referenceFiles = [];
    if (Array.isArray(st.uploadedTables)) st.uploadedTables = [];
    st.filename = null;
    st.format = null;
    st.sizeBytes = null;
    st.sheets = [];
    st.selectedSheet = "";
    st.error = "";
    return hadSelection;
  }

  function applyLauncherUploadStart(st) {
    st.localPath = "";
    if (Array.isArray(st.localPaths)) st.localPaths = [];
    st.sourceMode = null;
    st.runId = null;
    st.referenceFiles = [];
    if (Array.isArray(st.uploadedTables)) st.uploadedTables = [];
    st.referencePaths = [];
    st.refPathDraft = "";
    st.filename = null;
    st.format = null;
    st.sizeBytes = null;
    st.sheets = [];
    st.selectedSheet = "";
    st.error = "";
  }

  function resolveLauncherOpenMode(st) {
    if (st.sourceMode === "upload" && st.runId) return "upload";
    if (st.sourceMode === "path" || (Array.isArray(st.localPaths) && st.localPaths.length > 0)) return "path";
    return String(st.localPath || "").trim() ? "path" : null;
  }

  function renderActiveLauncher() {
    if (!state || state.hasSession === false || homeViewOpen) {
      const shell = document.getElementById("launcher-shell");
      if (shell) renderLauncherInto(shell);
    }
  }

  function openHomeView() {
    if (!state || state.hasSession === false) return;
    homeViewOpen = true;
    revealRawEvidence = false;
    rawEvidenceLoading = false;
    rawEvidenceCache.clear();
    rulesDrawerOpen = false;
    renderFilterCounts();
    renderRulesDrawer();
    closeRecheckModal(true);
    closeHelpModal();
    closeSettingsModal();
    closeCompileConfirmModal(true);
    launcherState.error = "";
    if (state.distillMode) launcherState.distillMode = state.distillMode;
    if (state.llmConfig && state.llmConfig.defaultPrivacyMode && !launcherState.scanChoiceTouched) {
      launcherState.scanChoice = state.llmConfig.defaultPrivacyMode;
    }
    renderTopbar();
    void fetchRecentRuns();
    void fetchRecentSources();
    void fetchDemoPresets(false);
  }

  function closeHomeView() {
    if (!state || state.hasSession === false || !homeViewOpen) return;
    homeViewOpen = false;
    renderTopbar();
  }

  async function fetchRecentRuns() {
    try {
      const { body } = await apiJson("/api/runs");
      if (body && body.ok && body.data && Array.isArray(body.data.runs)) {
        launcherState.recentRuns = body.data.runs;
        launcherState.runsLoaded = true;
        renderActiveLauncher();
      }
    } catch {
      // Keep previous list on transient error
    }
  }

  async function fetchRecentSources() {
    try {
      const { body } = await apiJson("/api/sources/recent");
      if (body && body.ok && body.data && Array.isArray(body.data.sources)) {
        launcherState.recentSources = body.data.sources;
        renderActiveLauncher();
      }
    } catch {
      // Keep the last visible source history on transient errors.
    }
  }

  async function deleteRecentSource(source) {
    if (!source || !source.id) return;
    if (!window.confirm("从最近添加的表记录中删除「" + source.fileName + "」？源文件不会被删除。")) return;
    const { body } = await apiJson("/api/sources/recent/" + encodeURIComponent(source.id), {
      method: "DELETE"
    });
    if (!body || !body.ok) {
      showToast((body && body.error && body.error.message) || "删除最近添加记录失败", "bad");
      return;
    }
    launcherState.historyTables = launcherState.historyTables.filter((item) => item.sourceId !== source.id);
    showToast("已删除最近添加记录", "ok");
    renderActiveLauncher();
    void fetchRecentSources();
  }

  async function deleteRecentRun(run) {
    if (!run || !run.runId) return;
    if (!window.confirm("删除历史诊断合集「" + run.sourceFile + "」？将删除该任务目录，源表文件不会被删除。")) return;
    const { body } = await apiJson("/api/runs/" + encodeURIComponent(run.runId), {
      method: "DELETE"
    });
    if (!body || !body.ok) {
      showToast((body && body.error && body.error.message) || "删除历史诊断失败", "bad");
      return;
    }
    showToast("已删除历史诊断", "ok");
    renderActiveLauncher();
    void fetchRecentRuns();
    void fetchRecentSources();
  }

  function launcherSelectedCount() {
    const activeCount = launcherState.sourceMode === "upload"
      ? launcherState.uploadedTables.length
      : launcherState.localPaths.length + (launcherState.localPath.trim() && !launcherState.localPaths.some((p) => p.path === launcherState.localPath.trim()) ? 1 : 0);
    return activeCount + launcherState.historyTables.length;
  }

  function isLauncherSourceSelected(sourceId) {
    if (!sourceId) return false;
    return [...launcherState.uploadedTables, ...launcherState.localPaths, ...launcherState.historyTables]
      .some((item) => item.sourceId === sourceId);
  }

  async function addRecentSource(source) {
    if (!source || launcherState.busy || isLauncherSourceSelected(source.id)) return;
    if (launcherSelectedCount() >= 11) {
      showToast("最多支持同时加入 11 张表", "bad");
      return;
    }
    launcherState.busy = true;
    launcherState.busyText = "识别文件中…";
    renderActiveLauncher();
    try {
      const { body } = await apiJson("/api/sources/recent/inspect", {
        method: "POST",
        body: JSON.stringify({ sourceId: source.id })
      });
      if (!body || !body.ok || !body.data) throw new Error((body && body.error && body.error.message) || "最近的表不可用");
      const d = body.data;
      const sheets = Array.isArray(d.sheets) ? d.sheets : [];
      launcherState.historyTables.push({
        sourceId: d.sourceId,
        filename: d.filename,
        format: d.format,
        sizeBytes: d.sizeBytes,
        sheets,
        selectedSheet: d.defaultSheet || sheets[0] || ""
      });
      launcherState.error = "";
      launcherState.errorSource = null;
      showToast("已加入：" + d.filename, "ok");
    } catch (err) {
      showToast((err && err.message) || "最近的表不可用", "bad");
    } finally {
      launcherState.busy = false;
      launcherState.busyText = "";
      renderActiveLauncher();
      void fetchRecentSources();
    }
  }

  function syncLegacyUploadMetaFromTables() {
    const first = launcherState.uploadedTables[0] || null;
    if (!first) {
      launcherState.sourceMode = null;
      launcherState.runId = null;
      launcherState.filename = null;
      launcherState.format = null;
      launcherState.sizeBytes = null;
      launcherState.sheets = [];
      launcherState.selectedSheet = "";
      return;
    }
    launcherState.sourceMode = "upload";
    launcherState.filename = first.filename;
    launcherState.format = first.format;
    launcherState.sizeBytes = first.sizeBytes;
    launcherState.sheets = Array.isArray(first.sheets) ? first.sheets : [];
    launcherState.selectedSheet = first.selectedSheet || launcherState.sheets[0] || "";
  }

  async function addUploadedTables(fileList) {
    const rawFiles = Array.from(fileList || []).filter(Boolean);
    if (!rawFiles.length) return;
    if (launcherState.sourceMode !== "upload" || !launcherState.runId) {
      applyLauncherUploadStart(launcherState);
    }
    const availableSlots = 11 - launcherState.uploadedTables.length - launcherState.historyTables.length;
    if (availableSlots <= 0) {
      showToast("最多支持同时导入 11 张表", "bad");
      return;
    }
    if (rawFiles.length > availableSlots) {
      showToast("最多支持 11 张表，已截取前 " + availableSlots + " 个文件", "bad");
    }
    const filesToUpload = rawFiles.slice(0, availableSlots);
    launcherState.busy = true;
    launcherState.busyText = filesToUpload.length > 1 ? "上传多张表格并识别结构…" : "上传并识别结构…";
    launcherState.error = "";
    launcherState.errorSource = null;
    startClientProgress("上传与结构识别", "准备接收 " + filesToUpload.length + " 个文件…", 5);
    renderActiveLauncher();
    let addedCount = 0;
    try {
      for (let fIdx = 0; fIdx < filesToUpload.length; fIdx += 1) {
        const fileObj = filesToUpload[fIdx];
        stepClientProgress(
          "上传并识别 (" + (fIdx + 1) + "/" + filesToUpload.length + ")",
          "正在写入临时工作区并探测编码：" + fileObj.name,
          Math.max(8, Math.round(((fIdx + 0.5) / filesToUpload.length) * 90)),
          "上传 " + fileObj.name,
        );
        const hdrs = {
          "Content-Type": "application/octet-stream",
          "X-Studio-Token": SESSION_TOKEN,
          "X-Upload-Role": "table",
          "X-Filename": encodeURIComponent(fileObj.name)
        };
        if (launcherState.runId) hdrs["X-Run-Id"] = launcherState.runId;
        const res = await fetch("/api/sources/upload", {
          method: "POST",
          headers: hdrs,
          body: fileObj
        });
        const body = await res.json();
        if (!res.ok || !body.ok || !body.data) {
          const msg = formatLlmErrorChinese((body && body.error && body.error.message) || ("上传失败：" + fileObj.name));
          launcherState.error = msg;
          launcherState.errorSource = "upload";
          failClientProgress(msg);
          showToast("上传未能加入，请查看卡片内错误详情", "bad");
          break;
        }
        const d = body.data;
        launcherState.runId = d.runId;
        launcherState.sourceMode = "upload";
        const sheets = Array.isArray(d.sheets) ? d.sheets : [];
        launcherState.uploadedTables.push({
          sourceId: d.sourceId,
          storedName: d.storedName || d.filename,
          filename: d.filename,
          format: d.format,
          sizeBytes: d.sizeBytes,
          sheets,
          selectedSheet: d.defaultSheet || sheets[0] || ""
        });
        addedCount += 1;
      }
      syncLegacyUploadMetaFromTables();
      if (addedCount > 0) {
        const totalNow = launcherState.uploadedTables.length;
        finishClientProgress("上传识别完成", "已就绪共 " + totalNow + " 张表格，可点击「开始体检」");
        showToast(totalNow > 1 ? ("已加入共 " + totalNow + " 张表格") : ("已识别：" + launcherState.uploadedTables[0].filename), "ok");
      }
    } catch {
      launcherState.error = "上传请求失败";
      launcherState.errorSource = "upload";
      failClientProgress("上传请求失败");
      showToast("上传请求失败", "bad");
    } finally {
      launcherState.busy = false;
      launcherState.busyText = "";
      renderActiveLauncher();
      void fetchRecentSources();
    }
  }

  async function uploadSelectedFiles(fileList) {
    await addUploadedTables(fileList);
  }

  async function uploadSelectedFile(file) {
    if (file) await addUploadedTables([file]);
  }

  async function addLocalPathSource(rawPath) {
    const p = String(rawPath || "").trim();
    if (!p) {
      launcherState.error = "请输入本机文件路径";
      launcherState.errorSource = "path";
      renderActiveLauncher();
      return false;
    }
    if (launcherState.sourceMode === "upload" || launcherState.uploadedTables.length > 0) {
      applyLauncherPathInput(launcherState, p);
    }
    if (launcherState.localPaths.length + launcherState.historyTables.length >= 11) {
      showToast("最多支持同时加入 11 张表", "bad");
      return false;
    }
    launcherState.errorSource = null;
    launcherState.busy = true;
    launcherState.busyText = "识别文件中…";
    renderActiveLauncher();
    try {
      const { body } = await apiJson("/api/sources/inspect-path", {
        method: "POST",
        body: JSON.stringify({ path: p })
      });
      if (!body || !body.ok || !body.data) {
        const msg = formatLlmErrorChinese((body && body.error && body.error.message) || "路径识别失败");
        launcherState.error = msg;
        launcherState.errorSource = "path";
        showToast("路径识别失败，请查看卡片内错误详情", "bad");
        return false;
      }
      const d = body.data;
      if (d.sourceId && launcherState.historyTables.some((item) => item.sourceId === d.sourceId)) {
        launcherState.error = "该表已加入";
        launcherState.errorSource = "path";
        return false;
      }
      const sheets = Array.isArray(d.sheets) ? d.sheets : [];
      const selectedSheet = d.defaultSheet || sheets[0] || "";
      const dupIdx = launcherState.localPaths.findIndex((item) => item.path === p);
      const entry = {
        sourceId: d.sourceId,
        path: p,
        filename: d.filename,
        format: d.format,
        sizeBytes: d.sizeBytes,
        sheets,
        selectedSheet
      };
      if (dupIdx >= 0) launcherState.localPaths[dupIdx] = entry;
      else launcherState.localPaths.push(entry);
      launcherState.sourceMode = "path";
      launcherState.runId = null;
      launcherState.localPath = "";
      launcherState.filename = entry.filename;
      launcherState.format = entry.format;
      launcherState.sizeBytes = entry.sizeBytes;
      launcherState.sheets = sheets;
      launcherState.selectedSheet = selectedSheet;
      launcherState.error = "";
      launcherState.errorSource = null;
      const total = launcherState.localPaths.length;
      showToast(total > 1 ? ("已加入共 " + total + " 张本地表") : ("已识别：" + d.filename), "ok");
      return true;
    } catch {
      launcherState.error = "识别请求失败";
      launcherState.errorSource = "path";
      showToast("识别请求失败", "bad");
      return false;
    } finally {
      launcherState.busy = false;
      launcherState.busyText = "";
      renderActiveLauncher();
      void fetchRecentSources();
    }
  }

  async function inspectPathSource(rawPath) {
    return await addLocalPathSource(rawPath);
  }

  function pickDefaultDemoPreset() {
    const list = Array.isArray(demoPresetsCache.datasets) ? demoPresetsCache.datasets : [];
    const available = list.filter((p) => p && p.available !== false);
    const minimal = available.find((p) => {
      const hay = [p.fileName, p.path, p.label, p.id].filter(Boolean).join(" ").toLowerCase();
      return hay.includes("clinic_minimal_demo.csv");
    });
    if (minimal) return minimal;
    if (available.length) return available[0];
    return {
      id: "examples:sample-data/clinic_minimal_demo.csv",
      label: "clinic_minimal_demo.csv",
      fileName: "clinic_minimal_demo.csv",
      path: "examples/sample-data/clinic_minimal_demo.csv"
    };
  }

  async function quickLaunchDemo() {
    if (launcherState.busy) return;
    if (!Array.isArray(demoPresetsCache.datasets) || demoPresetsCache.datasets.length === 0) {
      await fetchDemoPresets(true);
    }
    const preset = pickDefaultDemoPreset();
    await openDemoPreset(preset);
  }

  async function openDemoPreset(preset) {
    if (!preset || launcherState.busy || preset.available === false) return;
    launcherState.lastAction = { kind: "preset", preset };
    const privacyMode = launcherState.scanChoice === "local-llm"
      ? "local-llm"
      : (launcherState.scanChoice === "redacted" ? "redacted" : "offline");
    const strategy = launcherState.scanChoice === "offline" ? "non-ai" : "single";
    launcherState.busy = true;
    launcherState.busyText = "加载样例表并扫描中…";
    launcherState.error = "";
    startClientProgress("加载样例表与体检", "正在启动：" + (preset.label || preset.title || preset.id), 5, preset.mode === "run" ? null : "scan");
    renderActiveLauncher();
    try {
      const payload = preset.mode === "run" && preset.runId
        ? { mode: "run", runId: preset.runId }
        : preset.path || preset.filePath
          ? {
              mode: "path",
              path: preset.path || preset.filePath,
              ...(preset.sheet ? { sheet: preset.sheet } : {}),
              privacyMode,
              strategy,
              distillMode: launcherState.distillMode
            }
          : {
              mode: "demo",
              presetId: preset.id,
              privacyMode,
              strategy,
              distillMode: launcherState.distillMode
            };
      const { body } = await apiJson("/api/session/open", {
        method: "POST",
        body: JSON.stringify(payload)
      });
      if (!body || !body.ok) {
        if (handleCancelledOpen(body)) return;
        const diagnostic = diagnosticFromApiError(body && body.error);
        const msg = diagnostic && diagnostic.message
          || formatLlmErrorChinese((body && body.error && body.error.message) || "打开样例数据失败");
        launcherState.error = msg;
        failClientProgress(msg, diagnostic);
        showToast("打开样例未能完成，请查看卡片内错误详情", "bad");
        return;
      }
      finishClientProgress("样例体检完成", "已加载样例表与诊断结果");
      activeDraft = null;
      selectedCaseId = null;
      homeViewOpen = false;
      resetOverviewDetails();
      switchDeliveryPane("sql");
      switchTab("overview");
      showToast("已加载样例表：" + (preset.label || preset.title || preset.id), "ok");
      await loadState();
    } catch {
      launcherState.error = "打开样例数据失败";
      failClientProgress("打开样例数据失败");
      showToast("打开样例数据失败", "bad");
    } finally {
      launcherState.busy = false;
      launcherState.busyText = "";
      renderActiveLauncher();
    }
  }

  async function openFromLauncher() {
    const rawPath = launcherState.localPath.trim();
    const mode = resolveLauncherOpenMode(launcherState);
    const hasHistory = launcherState.historyTables.length > 0;
    if (!mode && !hasHistory) {
      launcherState.error = "请先导入表格文件或输入本机文件路径";
      launcherState.errorSource = launcherState.sourceTab === "path" ? "path" : "upload";
      renderActiveLauncher();
      return;
    }
    if (launcherSelectedCount() > 11) {
      showToast("最多支持同时加入 11 张表", "bad");
      return;
    }
    launcherState.lastAction = { kind: "launcher" };
    const privacyMode = launcherState.scanChoice === "local-llm"
      ? "local-llm"
      : (launcherState.scanChoice === "redacted" ? "redacted" : "offline");
    const strategy = launcherState.scanChoice === "offline" ? "non-ai" : "single";
    const isMulti = launcherSelectedCount() > 1;
    launcherState.busy = true;
    launcherState.busyText = isMulti ? "多表联合体检与编译闸门中…" : "体检与编译闸门中…";
    launcherState.error = "";
    startClientProgress(
      isMulti ? "多表联合体检" : "数据体检与编译",
      strategy === "single" ? "准备解析原表并调度 AI 诊断…" : "准备解析原表并运行确定性探针…",
      5,
      "scan",
    );
    renderActiveLauncher();
    try {
      let payload;
      if (hasHistory) {
        const activeEntries = mode === "upload"
          ? launcherState.uploadedTables.map((t) => ({
              stagedRunId: launcherState.runId,
              storedName: t.storedName || t.filename,
              filename: t.filename,
              ...(t.selectedSheet ? { sheet: t.selectedSheet } : {})
            }))
          : launcherState.localPaths.map((item) => ({
              path: item.path,
              ...(item.selectedSheet ? { sheet: item.selectedSheet } : {})
            }));
        if (mode === "path" && rawPath && !launcherState.localPaths.some((item) => item.path === rawPath)) {
          activeEntries.push({ path: rawPath });
        }
        const historyEntries = launcherState.historyTables.map((item) => ({
          sourceId: item.sourceId,
          ...(item.selectedSheet ? { sheet: item.selectedSheet } : {})
        }));
        payload = { mode: "path", paths: [...activeEntries, ...historyEntries], privacyMode, strategy, distillMode: launcherState.distillMode };
      } else if (mode === "upload") {
        const tables = launcherState.uploadedTables.map((t) => ({
          storedName: t.storedName || t.filename,
          filename: t.filename,
          ...(t.selectedSheet ? { sheet: t.selectedSheet } : {})
        }));
        payload = {
          mode: "upload",
          runId: launcherState.runId,
          tables,
          privacyMode,
          strategy,
          distillMode: launcherState.distillMode
        };
      } else {
        const pathEntries = launcherState.localPaths.map((item) => ({
          path: item.path,
          ...(item.selectedSheet ? { sheet: item.selectedSheet } : {})
        }));
        if (rawPath && !pathEntries.some((item) => item.path === rawPath) && pathEntries.length < 11) {
          pathEntries.push({
            path: rawPath,
            ...(launcherState.selectedSheet ? { sheet: launcherState.selectedSheet } : {})
          });
        }
        payload = pathEntries.length > 1
          ? {
              mode: "path",
              paths: pathEntries.slice(0, 11),
              privacyMode,
              strategy,
              distillMode: launcherState.distillMode
            }
          : {
              mode: "path",
              path: (pathEntries[0] && pathEntries[0].path) || rawPath,
              ...((pathEntries[0] && pathEntries[0].sheet) || launcherState.selectedSheet
                ? { sheet: (pathEntries[0] && pathEntries[0].sheet) || launcherState.selectedSheet }
                : {}),
              privacyMode,
              strategy,
              distillMode: launcherState.distillMode
            };
      }
      const { body } = await apiJson("/api/session/open", {
        method: "POST",
        body: JSON.stringify(payload)
      });
      if (!body || !body.ok) {
        if (handleCancelledOpen(body)) return;
        const diagnostic = diagnosticFromApiError(body && body.error);
        const msg = diagnostic && diagnostic.message
          || formatLlmErrorChinese((body && body.error && body.error.message) || "打开数据源失败");
        launcherState.error = msg;
        if (mode === "path" && !launcherState.uploadedTables.length) launcherState.errorSource = "path";
        failClientProgress(msg, diagnostic);
        showToast("体检未能完成，请查看卡片内错误详情", "bad");
        return;
      }
      finishClientProgress(isMulti ? "多表联合体检完成" : "体检与编译完成", "已生成洁净视图、案卷与哈希链凭单");
      activeDraft = null;
      selectedCaseId = null;
      homeViewOpen = false;
      resetOverviewDetails();
      switchDeliveryPane("sql");
      switchTab("overview");
      resetLauncherSelection();
      launcherDrafts.upload = null;
      launcherDrafts.path = null;
      launcherState.historyTables = [];
      launcherState.localPath = "";
      showToast(isMulti ? "多表联合体检完成，可在顶部随时切表" : "扫描完成，已生成初步结果", "ok");
      await loadState();
    } catch {
      launcherState.error = "体检请求失败";
      failClientProgress("体检请求失败");
      showToast("体检请求失败", "bad");
    } finally {
      launcherState.busy = false;
      launcherState.busyText = "";
      renderActiveLauncher();
    }
  }

  async function switchActiveTable(targetRunId) {
    if (!targetRunId || (state && state.runId === targetRunId)) return;
    const sel = document.getElementById("active-table-select");
    const prevRunId = (state && state.runId) || "";
    if (sel) sel.disabled = true;
    showToast("正在切换数据表…");
    try {
      const { body } = await apiJson("/api/session/switch-table", {
        method: "POST",
        body: JSON.stringify({ runId: targetRunId })
      });
      if (!body || !body.ok) {
        if (sel && prevRunId) sel.value = prevRunId;
        showToast((body && body.error && body.error.message) || "切换数据表失败", "bad");
        return;
      }
      activeDraft = null;
      selectedCaseId = null;
      lastVerify = null;
      detailPane = "plan";
      showToast("已切换至：" + ((body.data && body.data.sourceFile) || targetRunId), "ok");
      await loadState();
    } catch {
      if (sel && prevRunId) sel.value = prevRunId;
      showToast("切换数据表请求失败", "bad");
    } finally {
      if (sel) sel.disabled = false;
    }
  }

  async function openRecentRun(runId) {
    if (!runId || launcherState.busy) return;
    launcherState.busy = true;
    launcherState.busyText = "加载历史任务中…";
    launcherState.error = "";
    startClientProgress("加载历史任务", "正在恢复任务目录与工作区：" + runId, 15);
    renderActiveLauncher();
    try {
      const { body } = await apiJson("/api/session/open", {
        method: "POST",
        body: JSON.stringify({ mode: "run", runId })
      });
      if (!body || !body.ok) {
        const diagnostic = diagnosticFromApiError(body && body.error);
        const msg = diagnostic && diagnostic.message
          || (body && body.error && body.error.message)
          || "加载任务失败";
        launcherState.error = msg;
        failClientProgress(msg, diagnostic);
        showToast(msg, "bad");
        return;
      }
      finishClientProgress("历史任务已就绪", "已加载历史运行结果");
      activeDraft = null;
      selectedCaseId = null;
      homeViewOpen = false;
      resetOverviewDetails();
      switchDeliveryPane("sql");
      switchTab("overview");
      showToast("已切换到：" + (body.data && body.data.sourceFile ? body.data.sourceFile : runId), "ok");
      await loadState();
    } catch {
      launcherState.error = "加载历史任务失败";
      failClientProgress("加载历史任务失败");
      showToast("加载历史任务失败", "bad");
    } finally {
      launcherState.busy = false;
      launcherState.busyText = "";
      renderActiveLauncher();
    }
  }

  async function switchActiveSheet(sheetName) {
    if (!sheetName) return;
    const sel = document.getElementById("active-sheet-select");
    const prevSheet = (state && state.sheetName) || "";
    if (sel) sel.disabled = true;
    showToast("切换工作表并重新体检中…");
    try {
      const { body } = await apiJson("/api/session/settings", {
        method: "POST",
        body: JSON.stringify({ sheet: sheetName })
      });
      if (!body || !body.ok) {
        if (sel && prevSheet) sel.value = prevSheet;
        showToast((body && body.error && body.error.message) || "切换工作表失败", "bad");
        return;
      }
      activeDraft = null;
      selectedCaseId = null;
      showToast("已切换工作表：" + sheetName, "ok");
      await loadState();
    } catch {
      if (sel && prevSheet) sel.value = prevSheet;
      showToast("切换工作表请求失败", "bad");
    } finally {
      if (sel) sel.disabled = false;
    }
  }

  async function updateDistillMode(mode, selectEl) {
    const prevMode = (state && state.distillMode) || launcherState.distillMode || "offline";
    try {
      const { body } = await apiJson("/api/session/settings", {
        method: "POST",
        body: JSON.stringify({ distillMode: mode })
      });
      if (!body || !body.ok) {
        if (selectEl) selectEl.value = prevMode;
        showToast((body && body.error && body.error.message) || "更新提炼模式失败", "bad");
        return;
      }
      if (state) state.distillMode = body.data.distillMode;
      launcherState.distillMode = body.data.distillMode;
      showToast("规则提炼模式：" + settingsModeLabel(mode), "ok");
    } catch {
      if (selectEl) selectEl.value = prevMode;
      showToast("更新提炼模式失败", "bad");
    }
  }

  function renderLauncherInto(container) {
    clearNode(container);
    const rootWrap = el("div", { className: "launcher-card" });
    const defaultPreset = pickDefaultDemoPreset();
    const canResumeSession = Boolean(state && state.hasSession !== false && homeViewOpen);

    const bar = el("div", { className: "launcher-bar", id: "launcher-bar" }, [
      el("div", { className: "launcher-bar-left" }, [
        el("h1", { className: "launcher-bar-title", textContent: "打开数据" }),
        canResumeSession
          ? el("span", { className: "mono-tag", textContent: "当前表: " + (state.sourceFile || "未命名") })
          : null
      ]),
      el("div", { className: "launcher-bar-actions" }, [
        canResumeSession
          ? el("button", {
              type: "button",
              className: "btn primary sm",
              id: "launcher-resume-session-btn",
              disabled: launcherState.busy,
              textContent: "← 返回当前表",
              onClick: () => { closeHomeView(); }
            })
          : null,
        el("button", {
          type: "button",
          className: "btn sm",
          id: "launcher-quick-demo-btn",
          disabled: launcherState.busy,
          textContent: launcherState.busy ? (launcherState.busyText || "打开中…") : "打开样例表",
          onClick: () => { void quickLaunchDemo(); }
        })
      ])
    ]);
    rootWrap.appendChild(bar);

    const deck = el("div", { className: "launcher-deck" });
    const workspace = el("div", { className: "launcher-workspace" });
    const sourceTabs = el("div", { className: "launcher-source-tabs", role: "tablist", "aria-label": "选择数据来源" });
    for (const [mode, label] of [["upload", "选择文件"], ["path", "输入本机路径"]]) {
      const tab = el("button", {
        type: "button",
        className: "launcher-source-tab",
        id: "launcher-tab-" + mode,
        role: "tab",
        "aria-controls": "launcher-pane-" + mode,
        "aria-selected": launcherState.sourceTab === mode ? "true" : "false",
        tabindex: launcherState.sourceTab === mode ? "0" : "-1",
        disabled: launcherState.busy,
        textContent: label,
        onClick: () => { switchLauncherSource(mode); }
      });
      tab.addEventListener("keydown", (ev) => {
        if (ev.key === "ArrowLeft" || ev.key === "ArrowRight") {
          ev.preventDefault();
          switchLauncherSource(mode === "upload" ? "path" : "upload");
        }
      });
      sourceTabs.appendChild(tab);
    }
    workspace.appendChild(sourceTabs);

    // Source selection keeps the file and path drafts separate when switching tabs.
    const totalStagedTables = launcherSelectedCount();
    const hasStagedTables = totalStagedTables > 0;

    const uploadCol = el("div", {
      className: "launcher-col" + (launcherState.sourceTab === "upload" ? "" : " hidden"),
      id: "launcher-pane-upload",
      role: "tabpanel",
      "aria-labelledby": "launcher-tab-upload"
    });

    const fileInput = el("input", {
      type: "file",
      accept: ".csv,.tsv,.jsonl,.ndjson,.xlsx,.parquet",
      multiple: true,
      className: "hidden",
      id: "launcher-file-input"
    });
    fileInput.addEventListener("change", () => {
      if (fileInput.files && fileInput.files.length > 0) void addUploadedTables(fileInput.files);
      fileInput.value = "";
    });

    const dropTitle = !hasStagedTables
      ? "拖入或选择表格文件"
      : (totalStagedTables >= 11
          ? "已达批量上限（11 张表）"
          : ("+ 添加更多表格（已选 " + totalStagedTables + " 张）"));
    const dropSubText = !hasStagedTables
      ? "支持多表联合 · 最多 11 张"
      : "可继续添加表格";
    const dropChildren = [
      el("div", { className: "dropzone-title", textContent: dropTitle }),
      el("div", { className: "dropzone-sub", textContent: dropSubText })
    ];
    if (!hasStagedTables) {
      dropChildren.push(el("div", { className: "dropzone-sub", textContent: "CSV · TSV · JSONL · XLSX · Parquet" }));
    }
    const triggerDropzonePick = () => {
      if (launcherState.busy) return;
      if (totalStagedTables >= 11) {
        showToast("最多支持同时导入 11 张表", "bad");
        return;
      }
      fileInput.click();
    };
    const dropzone = el("div", {
      className: "dropzone" + (hasStagedTables ? " has-files" : ""),
      role: "button",
      tabindex: "0",
      "aria-label": "拖入或选择一张或多张表格文件"
    }, dropChildren);
    dropzone.addEventListener("click", triggerDropzonePick);
    dropzone.addEventListener("keydown", (ev) => {
      if ((ev.key === "Enter" || ev.key === " ") && !launcherState.busy) {
        ev.preventDefault();
        triggerDropzonePick();
      }
    });
    dropzone.addEventListener("dragover", (ev) => {
      ev.preventDefault();
      dropzone.classList.add("dragover");
    });
    dropzone.addEventListener("dragleave", () => { dropzone.classList.remove("dragover"); });
    dropzone.addEventListener("drop", (ev) => {
      ev.preventDefault();
      dropzone.classList.remove("dragover");
      if (launcherState.busy) return;
      if (ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files.length > 0) {
        void addUploadedTables(ev.dataTransfer.files);
      }
    });
    uploadCol.appendChild(fileInput);
    uploadCol.appendChild(dropzone);

    const optFields = [];
    const scanSel = el("select", {
      className: "compact-select",
      id: "launcher-scan-select",
      disabled: launcherState.busy,
      onChange: (ev) => {
        launcherState.scanChoice = ev.target.value;
        launcherState.scanChoiceTouched = true;
      }
    }, [
      el("option", { value: "offline", textContent: "纯离线" }),
      el("option", { value: "redacted", textContent: "脱敏单 Agent" }),
      el("option", { value: "local-llm", textContent: "本地/内网大模型" })
    ]);
    scanSel.value = launcherState.scanChoice;
    optFields.push(el("label", { className: "opt-field" }, [
      el("span", { className: "opt-label", textContent: "扫描模式" }),
      scanSel
    ]));

    const distillSel = el("select", {
      className: "compact-select",
      id: "launcher-distill-select",
      disabled: launcherState.busy,
      onChange: (ev) => { launcherState.distillMode = ev.target.value; }
    }, [
      el("option", { value: "offline", textContent: "离线规则模板" }),
      el("option", { value: "redacted", textContent: "境内脱敏模型" }),
      el("option", { value: "local-llm", textContent: "本地/内网模型" })
    ]);
    distillSel.value = launcherState.distillMode || "offline";
    optFields.push(el("label", { className: "opt-field" }, [
      el("span", { className: "opt-label", textContent: "规则提炼" }),
      distillSel
    ]));

    const buildLauncherErrAlert = (alertId, retryBtnId, onRetry) => {
      const errChildren = [el("span", { textContent: launcherState.error })];
      if (launcherState.scanChoice !== "offline") {
        const retryBtn = el("button", {
          type: "button",
          className: "btn sm",
          id: retryBtnId,
          textContent: "切回纯离线重试",
          onClick: onRetry
        });
        const openSettingsBtn = el("button", {
          type: "button",
          className: "btn sm",
          textContent: "检查模型设置",
          onClick: (ev) => { openSettingsModal(ev && ev.currentTarget); }
        });
        errChildren.push(el("div", { className: "launcher-err-actions" }, [retryBtn, openSettingsBtn]));
      }
      return el("div", {
        className: "launcher-err",
        ...(alertId ? { id: alertId } : {}),
        role: "alert"
      }, errChildren);
    };

    if (launcherState.error && launcherState.errorSource !== "path") {
      uploadCol.appendChild(buildLauncherErrAlert("", "launcher-retry-offline-btn", () => {
        launcherState.scanChoice = "offline";
        launcherState.error = "";
        if (launcherState.lastAction && launcherState.lastAction.kind === "preset") {
          void openDemoPreset(launcherState.lastAction.preset);
        } else {
          void openFromLauncher();
        }
      }));
    }

    const ctaText = launcherState.busy
      ? (launcherState.busyText || "处理中…")
      : (totalStagedTables > 1
          ? ("开始多表联合体检（" + totalStagedTables + " 张表）")
          : "开始体检并编译闸门");
    const ctaBtn = el("button", {
      type: "button",
      className: "btn primary",
      id: "launcher-start-btn",
      disabled: launcherState.busy,
      textContent: ctaText,
      onClick: () => { void openFromLauncher(); }
    });
    const controls = el("div", { className: "launcher-controls" }, [
      el("div", { className: "launcher-options" }, optFields),
      el("div", { className: "launcher-cta-row" }, [ctaBtn])
    ]);
    workspace.appendChild(uploadCol);

    const pathCol = el("div", {
      className: "launcher-col" + (launcherState.sourceTab === "path" ? "" : " hidden"),
      id: "launcher-pane-path",
      role: "tabpanel",
      "aria-labelledby": "launcher-tab-path"
    });

    const pathInputId = "launcher-path-input";
    const pathInput = el("input", {
      type: "text",
      className: "path-input",
      id: pathInputId,
      placeholder: "输入本机文件路径（回车或点加入，支持添加多张表）",
      "aria-label": "本机文件路径",
      value: launcherState.localPath,
      disabled: launcherState.busy
    });
    pathInput.addEventListener("input", () => {
      const selStart = pathInput.selectionStart;
      const selEnd = pathInput.selectionEnd;
      fileInput.value = "";
      if (launcherState.sourceMode === "upload" || launcherState.uploadedTables.length > 0) {
        const hadSel = applyLauncherPathInput(launcherState, pathInput.value);
        if (hadSel) {
          renderActiveLauncher();
          const nextInput = document.getElementById(pathInputId);
          if (nextInput) {
            nextInput.focus();
            if (typeof selStart === "number" && typeof selEnd === "number") {
              try { nextInput.setSelectionRange(selStart, selEnd); } catch {}
            }
          }
        }
      } else {
        launcherState.localPath = pathInput.value;
        launcherState.error = "";
      }
    });
    pathInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !launcherState.busy) {
        ev.preventDefault();
        void addLocalPathSource(pathInput.value);
      }
    });
    const inspectBtn = el("button", {
      type: "button",
      className: "btn",
      id: "launcher-inspect-btn",
      disabled: launcherState.busy || totalStagedTables >= 11,
      textContent: "加入",
      onClick: () => { void addLocalPathSource(pathInput.value); }
    });
    pathCol.appendChild(el("div", { className: "path-row" }, [pathInput, inspectBtn]));

    if (launcherState.error && launcherState.errorSource === "path") {
      pathCol.appendChild(buildLauncherErrAlert("launcher-path-err", "launcher-path-retry-offline-btn", () => {
        launcherState.scanChoice = "offline";
        launcherState.error = "";
        launcherState.errorSource = null;
        void openFromLauncher();
      }));
    }

    workspace.appendChild(pathCol);
    const stagedEntries = [
      ...launcherState.uploadedTables.map((table, index) => ({ kind: "upload", table, index })),
      ...launcherState.localPaths.map((table, index) => ({ kind: "path", table, index })),
      ...launcherState.historyTables.map((table, index) => ({ kind: "history", table, index }))
    ];
    const stagedSection = el("section", {
      className: "launcher-staged-section",
      id: "launcher-staged-section",
      "aria-label": "待体检表格"
    });
    stagedSection.appendChild(el("div", { className: "upload-list-head" }, [
      el("strong", { textContent: stagedEntries.length ? "待体检表格" : "尚未加入表格" }),
      el("div", { style: "display:flex;align-items:center;gap:8px;" }, [
        el("span", {
          className: "muted tabular",
          textContent: stagedEntries.length + " / 11"
        }),
        stagedEntries.length
          ? el("button", {
              type: "button",
              className: "btn sm",
              id: "launcher-clear-uploads-btn",
              disabled: launcherState.busy,
              textContent: "清空",
              onClick: () => {
                launcherState.historyTables = [];
                resetLauncherSelection();
                launcherState.localPath = "";
                renderActiveLauncher();
              }
            })
          : null
      ].filter(Boolean))
    ]));
    if (!stagedEntries.length) {
      stagedSection.appendChild(el("div", { className: "launcher-staged-empty", id: "launcher-upload-list" }, [
        el("span", { textContent: "选择文件，或从最近添加的表快速加入" })
      ]));
    } else {
      const stagedList = el("div", {
        className: "launcher-staged-list",
        id: "launcher-upload-list"
      });
      for (const [displayIndex, staged] of stagedEntries.entries()) {
        const table = staged.table;
        let sheetNode = null;
        if (Array.isArray(table.sheets) && table.sheets.length > 1) {
          sheetNode = el("select", {
            className: "compact-select",
            "aria-label": "选择工作表 " + table.filename,
            disabled: launcherState.busy,
            onChange: (ev) => { table.selectedSheet = ev.target.value; }
          }, table.sheets.map((sheet) => el("option", { value: sheet, textContent: sheet })));
          sheetNode.value = table.selectedSheet || table.sheets[0];
        }
        const isHistory = staged.kind === "history";
        const removeLabel = isHistory
          ? "移除历史表 " + table.filename
          : (staged.kind === "path" ? "移除路径 " + table.filename : "移除表格 " + table.filename);
        stagedList.appendChild(el("div", {
          className: "upload-ref-row launcher-staged-row",
          title: isHistory ? table.filename : (table.path || table.storedName || table.filename)
        }, [
          el("div", { className: "upload-ref-meta" }, [
            el("span", { className: "pill neutral", textContent: "表 " + (displayIndex + 1) }),
            el("span", { className: "upload-ref-name", textContent: table.filename }),
            table.format ? el("span", { className: "mono-tag", textContent: table.format.toUpperCase() }) : null,
            typeof table.sizeBytes === "number"
              ? el("span", { className: "muted upload-ref-size", textContent: fmtBytes(table.sizeBytes) })
              : null
          ].filter(Boolean)),
          el("div", { className: "detail-actions-inline" }, [
            sheetNode,
            el("button", {
              type: "button",
              className: "ref-chip-rm",
              "aria-label": removeLabel,
              disabled: launcherState.busy,
              textContent: "×",
              onClick: () => {
                if (staged.kind === "history") {
                  launcherState.historyTables.splice(staged.index, 1);
                } else if (staged.kind === "path") {
                  launcherState.localPaths.splice(staged.index, 1);
                  if (launcherState.localPaths.length === 0) resetLauncherSelection();
                } else {
                  launcherState.uploadedTables.splice(staged.index, 1);
                  if (launcherState.uploadedTables.length === 0) resetLauncherSelection();
                  else syncLegacyUploadMetaFromTables();
                }
                renderActiveLauncher();
              }
            })
          ].filter(Boolean))
        ]));
      }
      stagedSection.appendChild(stagedList);
    }
    workspace.appendChild(stagedSection);
    deck.appendChild(workspace);
    const secondary = el("div", { className: "launcher-secondary" });

    if (Array.isArray(demoPresetsCache.datasets) && demoPresetsCache.datasets.length) {
      const presetGrid = el("div", {
        className: "demo-preset-grid",
        id: "launcher-demo-presets"
      });
      for (const preset of demoPresetsCache.datasets.slice(0, 5)) {
        if (defaultPreset && preset.id === defaultPreset.id) continue;
        const disabled = launcherState.busy || preset.available === false;
        presetGrid.appendChild(el("button", {
          type: "button",
          className: "demo-preset-btn",
          disabled,
          onClick: () => { void openDemoPreset(preset); }
        }, [
          el("div", { className: "demo-preset-title", textContent: preset.label || preset.title || preset.name || preset.id }),
          preset.description || preset.summary
            ? el("div", { className: "demo-preset-desc", textContent: preset.description || preset.summary })
            : null,
          preset.available === false ? el("span", { className: "pill neutral", textContent: "未找到文件" }) : null
        ]));
      }
      if (presetGrid.children.length && launcherState.recentSources.length === 0) workspace.appendChild(el("details", { className: "launcher-examples" }, [
        el("summary", { textContent: "其他样例" }),
        presetGrid
      ]));
    }
    const sourceSection = el("section", {
      className: "launcher-history-section launcher-recent-source-section",
      "aria-label": "最近添加的表"
    });
    const unselectedRecentSources = launcherState.recentSources.filter(
      (source) => !isLauncherSourceSelected(source.id)
    );
    const recentSourceCountLabel = unselectedRecentSources.length === launcherState.recentSources.length
      ? String(launcherState.recentSources.length)
      : (unselectedRecentSources.length + " / " + launcherState.recentSources.length);
    sourceSection.appendChild(
      el("div", { className: "launcher-history-head" }, [
        el("h2", { className: "card-title", textContent: "最近添加的表" }),
        el("span", {
          className: "muted tabular",
          textContent: recentSourceCountLabel,
          title: launcherState.recentSources.length > unselectedRecentSources.length
            ? "已加入当前批次的表不再重复显示"
            : ""
        })
      ])
    );
    const sourceList = el("div", { className: "recent-list", id: "launcher-recent-sources" });
    if (!unselectedRecentSources.length) {
      sourceList.appendChild(el("div", {
        className: "empty",
        textContent: launcherState.recentSources.length ? "最近添加的表均已加入" : "暂无添加记录"
      }));
    } else {
      for (const source of unselectedRecentSources) {
        sourceList.appendChild(el("div", { className: "launcher-history-row" }, [
          el("button", {
            type: "button", className: "launcher-source-item", disabled: launcherState.busy,
            "aria-label": "加入 " + source.fileName,
            onClick: () => { void addRecentSource(source); }
          }, [
            el("span", { className: "launcher-source-item-main" }, [
              el("strong", { className: "recent-name", textContent: source.fileName }),
              el("span", { className: "muted", textContent: [String(source.format || "").toUpperCase(), fmtBytes(source.sizeBytes), fmtTimeShort(source.updatedAt)].filter(Boolean).join(" · ") })
            ]),
            el("span", { className: "launcher-source-add", textContent: "+ 加入" })
          ]),
          el("button", {
            type: "button",
            className: "history-delete-btn",
            title: "删除最近添加记录（不删除源文件）",
            "aria-label": "删除最近添加记录 " + source.fileName,
            disabled: launcherState.busy,
            onClick: (ev) => { ev.stopPropagation(); void deleteRecentSource(source); }
          }, ["删除"])
        ]));
      }
    }
    sourceSection.appendChild(sourceList);
    workspace.appendChild(sourceSection);
    workspace.appendChild(controls);

    const recentCol = el("section", { className: "launcher-history-section", "aria-label": "历史诊断合集" });
    recentCol.appendChild(el("div", { className: "launcher-history-head" }, [
      el("h2", { className: "card-title", textContent: "历史诊断合集" }),
      el("span", { className: "muted tabular", textContent: String(launcherState.recentRuns.length) })
    ]));
    const recentList = el("div", { className: "recent-list", id: "launcher-history-runs" });
    if (!launcherState.recentRuns.length) {
      recentList.appendChild(el("div", { className: "empty", textContent: "暂无历史任务" }));
    } else {
      for (const run of launcherState.recentRuns) {
        const groupFiles = Array.isArray(run.groupFiles) ? run.groupFiles : [];
        const meta = el("div", { className: "recent-meta" }, [
          run.groupSize > 1 ? el("span", { className: "pill accent", textContent: "联合 " + run.groupSize + " 表" }) : null,
          run.sheetName ? el("span", { className: "pill neutral", textContent: "Sheet: " + run.sheetName }) : null,
          typeof run.healthScore === "number"
            ? el("span", { className: "pill neutral", textContent: run.healthScore.toFixed(1) + (run.healthGrade ? " · " + run.healthGrade : "") })
            : null,
          el("span", { className: "pill " + (run.pendingCount > 0 ? "warn" : "ok"), textContent: "待裁 " + run.pendingCount }),
          run.hasGate ? el("span", { className: "pill ok", textContent: "已编译" }) : null,
          run.updatedAt ? el("span", { textContent: fmtTimeShort(run.updatedAt) }) : null
        ]);
        recentList.appendChild(el("div", { className: "launcher-history-row" }, [
          el("button", {
            type: "button",
            className: "recent-item",
            title: groupFiles.length > 1 ? ("联合表集：" + groupFiles.join(" / ")) : run.sourceFile,
            disabled: launcherState.busy,
            onClick: () => { void openRecentRun(run.runId); }
          }, [
            el("span", { className: "launcher-run-main" }, [
              el("span", { className: "launcher-run-title-row" }, [
                el("span", { className: "recent-name", textContent: run.sourceFile }),
                el("span", { className: "launcher-run-action", textContent: "查看诊断 →" })
              ]),
              groupFiles.length > 1 ? el("span", { className: "launcher-run-files", textContent: groupFiles.join(" · ") }) : null
            ].filter(Boolean)),
            meta
          ]),
          el("button", {
            type: "button",
            className: "history-delete-btn",
            title: "删除历史诊断合集（不删除源表）",
            "aria-label": "删除历史诊断 " + run.sourceFile,
            disabled: launcherState.busy,
            onClick: (ev) => { ev.stopPropagation(); void deleteRecentRun(run); }
          }, ["删除"])
        ]));
      }
    }
    recentCol.appendChild(recentList);
    secondary.appendChild(recentCol);
    deck.appendChild(secondary);

    rootWrap.appendChild(deck);
    container.appendChild(rootWrap);
  }

  async function runProbeQuery(sqlText) {
    const sql = String(sqlText || "").trim();
    if (!sql) {
      showToast("请输入 SQL 查询", "bad");
      return;
    }
    const reqGen = sessionGen;
    try {
      const { body } = await apiJson("/api/probe-query", {
        method: "POST",
        body: JSON.stringify({ sql })
      });
      if (reqGen !== sessionGen) return;
      const fold = document.getElementById("delivery-sql-fold");
      if (fold) fold.open = true;
      renderProbeResult(body);
    } catch {
      if (reqGen === sessionGen) showToast("查询请求失败", "bad");
    }
  }

  async function loadState() {
    hideAlertBanner();
    const seq = ++stateReqSeq;
    const wasLauncher = Boolean(state && state.hasSession === false);
    const { body } = await apiJson("/api/state");
    if (seq !== stateReqSeq) return;
    const nextKey = computeSessionKey(body);
    const sessionChanged = nextKey !== activeSessionKey;
    state = body;
    evidenceCache.clear();
    rawEvidenceCache.clear();
    if (sessionChanged) {
      sessionGen += 1;
      activeSessionKey = nextKey;
      activeDraft = null;
      selectedCaseId = null;
      demoPresetsCache.sqlProbes = [];
      demoPresetsCache.loadedForKey = null;
      closeCompileConfirmModal(true);
      resetSessionPanels();
    }
    if (state.hasSession === false) {
      homeViewOpen = false;
      selectedCaseId = null;
      renderTopbar();
      void fetchRecentRuns();
      void fetchRecentSources();
      void fetchDemoPresets(sessionChanged);
      return;
    }
    if (wasLauncher) {
      switchTab("overview");
    }
    const visible = getOrderedVisibleCases();
    if (!visible.length) {
      selectedCaseId = null;
    } else if (!selectedCaseId || !visible.some((c) => c.caseId === selectedCaseId)) {
      const next = visible.find(isYourCallCase) || visible[0];
      selectedCaseId = next ? next.caseId : null;
    }
    renderTopbar();
    renderOverviewTab();
    renderQueue();
    renderDetail();
    renderRulesDrawer();
    renderProbePresets();
    renderRecheckPresets();
    renderStaticPurificationChecklist();
    renderDeliveryHome();
    if (sessionChanged) {
      void fetchDemoPresets(true);
    }
    if (selectedCaseId) {
      void loadEvidenceFor(selectedCaseId);
    }
    void runVerify(false);
  }

  async function decideActive(to) {
    const c = activeCase();
    if (!c || c.status !== "AWAITING_HUMAN") return;
    if (to === "APPROVED" && c.canApprove === false) {
      showToast("该案卷仅支持隔离或驳回", "warn");
      return;
    }
    if (to === "QUARANTINED" && c.canQuarantine === false) {
      showToast("该案卷仅支持批准或驳回", "warn");
      return;
    }
    const { body } = await apiJson("/api/cases/" + encodeURIComponent(c.caseId) + "/decide", {
      method: "POST",
      body: JSON.stringify({
        to,
        sourceSha256: c.sourceSha256,
        caseVersion: c.caseVersion
      })
    });
    if (!body.ok) {
      if (body.error && (body.error.code === "STALE_CASE_VERSION" || body.error.code === "SOURCE_HASH_DRIFT")) {
        showAlertBanner(body.error.code + " · " + body.error.message);
      } else {
        showToast((body.error && body.error.message) || "裁决失败", "bad");
      }
      return;
    }
    const privacyReview = Boolean(c.uiHints && c.uiHints.privacyReview);
    showToast(
      c.caseId + " → " + (privacyReview ? (to === "APPROVED" ? "已保留掩码列" : "已从交付视图删除该列") : (STATUS_LABELS[to] || to)),
      "ok"
    );
    await loadState();
  }

  async function undoCaseDecision() {
    const c = activeCase();
    if (!canUndoCase(c)) return;
    const prior = c.status === "AUTO_APPROVED" ? "自动通过" : (STATUS_LABELS[c.status] || c.status);
    const confirmed = typeof window.confirm === "function"
      ? window.confirm("撤销该案卷的「" + prior + "」处置并回到待裁决？\\n已编译闸门会失效，需要重新编译。")
      : true;
    if (!confirmed) return;
    const { body } = await apiJson("/api/cases/" + encodeURIComponent(c.caseId) + "/decide", {
      method: "POST",
      body: JSON.stringify({
        to: "AWAITING_HUMAN",
        reason: "人工撤销已处理裁决",
        sourceSha256: c.sourceSha256,
        caseVersion: c.caseVersion
      })
    });
    if (!body.ok) {
      if (body.error && (body.error.code === "STALE_CASE_VERSION" || body.error.code === "SOURCE_HASH_DRIFT")) {
        showAlertBanner(body.error.code + " · " + body.error.message);
      } else {
        showToast((body.error && body.error.message) || "撤销失败", "bad");
      }
      return;
    }
    showToast(c.caseId + " 已撤销，回到待裁决", "ok");
    await loadState();
  }

  async function submitRejectAndDistill() {
    const c = activeCase();
    const input = document.getElementById("reject-reason");
    if (!canRejectCase(c) || !input) return;
    const reason = input.value.trim();
    if (!reason) {
      showToast("请填写驳回理由", "bad");
      input.focus();
      return;
    }
    const reqGen = sessionGen;
    const { body } = await apiJson("/api/rules/distill", {
      method: "POST",
      body: JSON.stringify({
        caseId: c.caseId,
        reason,
        rejectFirst: c.status !== "REJECTED",
        sourceSha256: c.sourceSha256,
        caseVersion: c.caseVersion,
        autoBacktest: true
      })
    });
    if (reqGen !== sessionGen) return;
    if (!body.ok) {
      if (body.error && (body.error.code === "STALE_CASE_VERSION" || body.error.code === "SOURCE_HASH_DRIFT")) {
        showAlertBanner(body.error.code + " · " + body.error.message);
      } else {
        showToast((body.error && body.error.message) || "规则提炼失败", "bad");
      }
      return;
    }
    activeDraft = {
      caseId: c.caseId,
      rule: body.data.rule,
      backtest: body.data.backtest
    };
    showToast("已提炼规则并完成回测", "ok");
    await loadState();
  }

  async function runRuleBacktest(ruleId) {
    if (!ruleId) return;
    const { body } = await apiJson("/api/rules/" + encodeURIComponent(ruleId) + "/backtest", {
      method: "POST",
      body: JSON.stringify({})
    });
    if (!body || !body.ok) {
      showToast((body && body.error && body.error.message) || "回测失败", "bad");
      return;
    }
    showToast("规则回测完成", "ok");
    await loadState();
  }

  async function commitRule(ruleId, stage, force, explicitCaseId) {
    const targetCase = explicitCaseId && state && Array.isArray(state.cases)
      ? state.cases.find((x) => x.caseId === explicitCaseId)
      : activeCase();
    if (!targetCase) return;
    const { body } = await apiJson("/api/rules/" + encodeURIComponent(ruleId) + "/commit", {
      method: "POST",
      body: JSON.stringify({
        caseId: targetCase.caseId,
        sourceSha256: targetCase.sourceSha256,
        caseVersion: targetCase.caseVersion,
        stage,
        force: Boolean(force),
        confirmCapability: Boolean(force || stage === "enforced")
      })
    });
    if (!body.ok) {
      showToast((body.error && (body.error.code + ": " + body.error.message)) || "规则入库失败", "bad");
      return;
    }
    activeDraft = {
      caseId: targetCase.caseId,
      rule: body.data.rule,
      backtest: activeDraft ? activeDraft.backtest : null
    };
    showToast("规则已进入 " + stage, "ok");
    await loadState();
  }

  async function archiveRule(ruleId) {
    if (!ruleId) return;
    const { body } = await apiJson("/api/rules/" + encodeURIComponent(ruleId) + "/archive", {
      method: "POST",
      body: JSON.stringify({})
    });
    if (!body || !body.ok) {
      showToast((body && body.error && body.error.message) || "归档规则失败", "bad");
      return;
    }
    if (activeDraft && activeDraft.rule && activeDraft.rule.id === ruleId) {
      activeDraft = null;
    }
    showToast("规则已归档：" + ruleId, "ok");
    await loadState();
  }

  async function exportReplay() {
    const reqGen = sessionGen;
    setExportControlsBusy(true, "export-replay");
    try {
      const headers = {
        "X-Studio-Token": SESSION_TOKEN,
        ...(state && state.hasSession && state.sessionId ? { "X-Studio-Session-Id": state.sessionId } : {}),
        ...(state && state.hasSession && state.runId ? { "X-Studio-Run-Id": state.runId } : {})
      };
      const res = await fetch("/api/export-replay", { headers });
      if (reqGen !== sessionGen) return;
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        showToast((err && err.error && err.error.message) || "导出 replay.html 失败", "bad");
        return;
      }
      const html = await res.text();
      if (reqGen !== sessionGen) return;
      const blob = new Blob([html], { type: "text/html;charset=utf-8" });
      const saved = await saveBlobForDownload(blob, "replay.html");
      if (reqGen === sessionGen) {
        showToast(
          saved && saved.status === "cancelled" ? "已取消保存 replay.html" : "已导出离线校验 replay.html",
          saved && saved.status === "cancelled" ? "warn" : "ok",
        );
      }
    } catch (err) {
      if (reqGen === sessionGen) showToast((err && err.message) || "导出 replay.html 失败", "bad");
    } finally {
      if (reqGen === sessionGen) setExportControlsBusy(false);
    }
  }

  function connectSse() {
    const dot = document.getElementById("sse-dot");
    const label = document.getElementById("sse-label");
    if (typeof EventSource === "undefined") return;
    const es = new EventSource("/api/events?token=" + encodeURIComponent(SESSION_TOKEN));
    es.addEventListener("connected", () => {
      if (dot) dot.className = "sse-dot live";
      if (label) label.textContent = "实时同步";
    });
    const refresh = () => { void loadState(); };
    es.addEventListener("case_updated", refresh);
    es.addEventListener("rule_distilled", refresh);
    es.addEventListener("rule_backtested", refresh);
    es.addEventListener("rule_committed", refresh);
    es.addEventListener("rule_archived", refresh);
    es.addEventListener("gate_compiled", refresh);
    es.addEventListener("task_progress", (ev) => {
      try {
        const parsed = ev && ev.data ? JSON.parse(ev.data) : null;
        if (parsed && parsed.payload) {
          applyServerProgress(parsed.payload);
        }
      } catch {}
    });
    es.addEventListener("session_changed", (ev) => {
      try {
        const parsed = ev && ev.data ? JSON.parse(ev.data) : null;
        if (parsed && parsed.payload && parsed.payload.reason === "llm_settings_updated") {
          void loadState();
          return;
        }
      } catch {}
      sessionGen += 1;
      activeSessionKey = "";
      activeDraft = null;
      selectedCaseId = null;
      homeViewOpen = false;
      demoPresetsCache.sqlProbes = [];
      demoPresetsCache.loadedForKey = null;
      resetSessionPanels();
      closeCompileConfirmModal();
      void loadState();
    });
    es.onerror = () => {
      if (dot) dot.className = "sse-dot";
      if (label) label.textContent = "重连中";
    };
  }

  function initShortcuts() {
    document.addEventListener("keydown", (ev) => {
      if (compileConfirmOpen && ev.key === "Tab") {
        const focusables = [
          document.getElementById("compile-confirm-close"),
          document.getElementById("compile-confirm-cancel"),
          document.getElementById("compile-confirm-proceed")
        ].filter((node) => Boolean(node && !node.disabled));
        if (focusables.length) {
          ev.preventDefault();
          const cur = (typeof document !== "undefined" ? document.activeElement : null) || ev.target;
          const idx = focusables.indexOf(cur);
          const nextIdx = ev.shiftKey
            ? (idx <= 0 ? focusables.length - 1 : idx - 1)
            : (idx < 0 || idx >= focusables.length - 1 ? 0 : idx + 1);
          if (typeof focusables[nextIdx].focus === "function") focusables[nextIdx].focus();
        }
        return;
      }
      if (ev.key === "Escape") {
        if (settingsModalOpen) {
          ev.preventDefault();
          closeSettingsModal();
          return;
        }
        if (helpModalOpen) {
          ev.preventDefault();
          closeHelpModal();
          return;
        }
        if (compileConfirmOpen) {
          ev.preventDefault();
          closeCompileConfirmModal();
          return;
        }
        if (recheckModalOpen) {
          ev.preventDefault();
          closeRecheckModal();
          return;
        }
        if (rulesDrawerOpen) {
          ev.preventDefault();
          closeRulesDrawer();
          return;
        }
        if (homeViewOpen && state && state.hasSession !== false) {
          ev.preventDefault();
          closeHomeView();
          return;
        }
      }
      if (ev.repeat || homeViewOpen || rulesDrawerOpen || recheckModalOpen || compileConfirmOpen || helpModalOpen || settingsModalOpen || !state || state.hasSession === false) return;
      const target = ev.target;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        return;
      }
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      const activeEl = typeof document !== "undefined" ? document.activeElement : null;
      const inMainTabs = isInsideElement(target, "main-tab-nav") || isInsideElement(activeEl, "main-tab-nav");
      const key = ev.key.toLowerCase();
      if (inMainTabs && ["ArrowRight", "ArrowLeft", "Home", "End"].includes(ev.key)) {
        handleMainTabNavKeydown(ev);
        return;
      }
      if (key === "j") {
        if (activeTab !== "review") switchTab("review");
        ev.preventDefault();
        stepCaseSelection(1);
      } else if (key === "k") {
        if (activeTab !== "review") switchTab("review");
        ev.preventDefault();
        stepCaseSelection(-1);
      } else if (key === "a") {
        if (activeTab !== "review") return;
        ev.preventDefault();
        void decideActive("APPROVED");
      } else if (key === "q") {
        if (activeTab !== "review") return;
        ev.preventDefault();
        void decideActive("QUARANTINED");
      } else if (key === "r") {
        if (activeTab !== "review") return;
        const c = activeCase();
        if (!canRejectCase(c)) return;
        ev.preventDefault();
        openRejectBox();
      } else if (key === "u") {
        if (activeTab !== "review") return;
        const c = activeCase();
        if (!canUndoCase(c)) return;
        ev.preventDefault();
        void undoCaseDecision();
      }
    });
  }

  const MAIN_TAB_IDS = ["overview", "review", "delivery"];

  function handleMainTabNavKeydown(ev) {
    if (!ev || ev._dcTabHandled) return;
    if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(ev.key)) return;
    ev._dcTabHandled = true;
    ev.preventDefault();
    const curIdx = Math.max(0, MAIN_TAB_IDS.indexOf(activeTab));
    let nextIdx = curIdx;
    if (ev.key === "ArrowRight") nextIdx = (curIdx + 1) % MAIN_TAB_IDS.length;
    else if (ev.key === "ArrowLeft") nextIdx = (curIdx - 1 + MAIN_TAB_IDS.length) % MAIN_TAB_IDS.length;
    else if (ev.key === "Home") nextIdx = 0;
    else if (ev.key === "End") nextIdx = MAIN_TAB_IDS.length - 1;
    const nextTab = MAIN_TAB_IDS[nextIdx];
    switchTab(nextTab);
    const nextBtn = document.getElementById("tab-btn-" + nextTab);
    if (nextBtn && typeof nextBtn.focus === "function") nextBtn.focus();
  }

  async function boot() {
    initTheme();
    initPresenter();
    initShortcuts();

    const mainTabNav = document.getElementById("main-tab-nav");
    if (mainTabNav) mainTabNav.addEventListener("keydown", handleMainTabNavKeydown);
    for (const tabId of MAIN_TAB_IDS) {
      const btn = document.getElementById("tab-btn-" + tabId);
      if (btn) {
        btn.addEventListener("click", () => { switchTab(tabId); });
        btn.addEventListener("keydown", handleMainTabNavKeydown);
      }
    }

    const brandHomeBtn = document.getElementById("brand-home-btn");
    if (brandHomeBtn) brandHomeBtn.addEventListener("click", () => {
      if (state && state.hasSession !== false && !homeViewOpen) openHomeView();
    });
    const backHomeBtn = document.getElementById("back-home-btn");
    if (backHomeBtn) backHomeBtn.addEventListener("click", () => { openHomeView(); });
    const gpToggleLogsBtn = document.getElementById("gp-toggle-logs-btn");
    if (gpToggleLogsBtn) gpToggleLogsBtn.addEventListener("click", () => {
      gpLogsOpen = !gpLogsOpen;
      renderGlobalProgress();
    });
    const gpCloseBtn = document.getElementById("gp-close-btn");
    if (gpCloseBtn) gpCloseBtn.addEventListener("click", () => { closeGlobalProgress(); });
    const gpCancelBtn = document.getElementById("gp-cancel-btn");
    if (gpCancelBtn) gpCancelBtn.addEventListener("click", () => { cancelScan(); });
    const gpDebugBtn = document.getElementById("gp-debug-btn");
    if (gpDebugBtn) gpDebugBtn.addEventListener("click", () => { void copyTaskDebugDetails(); });
    const gpBar = document.getElementById("global-progress-bar");
    if (gpBar) gpBar.addEventListener("keydown", (event) => {
      if (taskProgressView.active && isFullscreenProgressKind(taskProgressView.kind) && event.key === "Tab") {
        event.preventDefault();
        if (taskProgressView.kind === "scan" && gpCancelBtn && !gpCancelBtn.disabled) gpCancelBtn.focus();
        else if (typeof gpBar.focus === "function") gpBar.focus();
      }
    });
    const gpSummaryBtn = document.getElementById("gp-summary-btn");
    if (gpSummaryBtn) gpSummaryBtn.addEventListener("click", () => {
      gpLogsOpen = true;
      renderGlobalProgress();
    });

    for (const dKey of ["sql", "verify", "export"]) {
      const dBtn = document.getElementById("delivery-subtab-" + dKey);
      if (dBtn) dBtn.addEventListener("click", () => { switchDeliveryPane(dKey); });
    }
    const overviewNextReviewBtn = document.getElementById("overview-next-review-btn");
    if (overviewNextReviewBtn) overviewNextReviewBtn.addEventListener("click", () => {
      const cases = state && Array.isArray(state.cases) ? state.cases : [];
      const pending = cases.filter(isPendingCase);
      caseFilter = pending.length > 0 ? "pending" : "all";
      const visible = getOrderedVisibleCases();
      if (visible.length) {
        selectedCaseId = visible[0].caseId;
        void loadEvidenceFor(selectedCaseId);
      }
      renderQueue();
      renderDetail();
      switchTab("review");
    });
    const helpDrawerBtn = document.getElementById("help-drawer-btn");
    if (helpDrawerBtn) helpDrawerBtn.addEventListener("click", () => { openHelpModal(helpDrawerBtn); });
    const settingsDrawerBtn = document.getElementById("settings-drawer-btn");
    if (settingsDrawerBtn) settingsDrawerBtn.addEventListener("click", () => { openSettingsModal(settingsDrawerBtn); });
    const closeSettingsBtn = document.getElementById("close-settings-btn");
    if (closeSettingsBtn) closeSettingsBtn.addEventListener("click", () => { closeSettingsModal(); });
    const settingsModal = document.getElementById("settings-modal");
    if (settingsModal) settingsModal.addEventListener("click", (ev) => {
      if (ev.target === settingsModal) closeSettingsModal();
    });
    const settingsPresetSel = document.getElementById("settings-preset-select");
    if (settingsPresetSel) settingsPresetSel.addEventListener("change", () => { applySettingsPreset(settingsPresetSel.value); });
    const settingsModeSel = document.getElementById("settings-mode-select");
    if (settingsModeSel) settingsModeSel.addEventListener("change", () => { settingsLlmDirty = true; });
    const settingsScanModeSel = document.getElementById("settings-scan-mode-select");
    if (settingsScanModeSel) settingsScanModeSel.addEventListener("change", () => { settingsLlmDirty = true; });
    const settingsAllowCustomCb = document.getElementById("settings-allow-custom-endpoint");
    if (settingsAllowCustomCb) settingsAllowCustomCb.addEventListener("change", () => { settingsLlmDirty = true; });
    const settingsEndpointInput = document.getElementById("settings-endpoint-input");
    if (settingsEndpointInput) settingsEndpointInput.addEventListener("input", () => {
      settingsLlmDirty = true;
      settingsResetEndpointPending = false;
      if (settingsDiscoveredEndpoint && settingsEndpointInput.value.trim() !== settingsDiscoveredEndpoint) {
        renderDiscoveredModels([], "");
      }
      syncPresetDropdownFromInputs();
    });
    const settingsModelInput = document.getElementById("settings-model-input");
    if (settingsModelInput) settingsModelInput.addEventListener("input", () => {
      settingsLlmDirty = true;
      syncDiscoveredModelsSelection();
      syncPresetDropdownFromInputs();
    });
    const settingsFetchModelsBtn = document.getElementById("settings-fetch-models-btn");
    if (settingsFetchModelsBtn) settingsFetchModelsBtn.addEventListener("click", () => { void fetchLlmModels(); });
    const settingsDiscoveredSelect = document.getElementById("settings-discovered-models-select");
    if (settingsDiscoveredSelect) settingsDiscoveredSelect.addEventListener("change", () => {
      if (settingsDiscoveredSelect.value) selectDiscoveredModel(settingsDiscoveredSelect.value);
    });
    const settingsResetEndpointBtn = document.getElementById("settings-reset-endpoint-btn");
    if (settingsResetEndpointBtn) settingsResetEndpointBtn.addEventListener("click", () => {
      settingsLlmDirty = true;
      settingsResetEndpointPending = true;
      if (settingsEndpointInput) settingsEndpointInput.value = "";
      renderDiscoveredModels([], "");
      syncPresetDropdownFromInputs();
      setSettingsFeedback("", "保存后将清除自定义地址，恢复读取环境变量 DATACLINIC_BASE_URL（未配置时为空）");
    });
    const settingsToggleKeyBtn = document.getElementById("settings-toggle-apikey-btn");
    if (settingsToggleKeyBtn) settingsToggleKeyBtn.addEventListener("click", () => {
      const keyInput = document.getElementById("settings-apikey-input");
      if (!keyInput) return;
      const show = keyInput.type !== "text";
      keyInput.type = show ? "text" : "password";
      settingsToggleKeyBtn.textContent = show ? "隐藏" : "显示";
    });
    const settingsClearKeyBtn = document.getElementById("settings-clear-apikey-btn");
    if (settingsClearKeyBtn) settingsClearKeyBtn.addEventListener("click", () => {
      settingsLlmDirty = true;
      settingsClearKeyPending = true;
      const keyInput = document.getElementById("settings-apikey-input");
      if (keyInput) {
        keyInput.value = "";
        keyInput.placeholder = "保存后将清除已存储密钥";
      }
      syncLlmStatusPills();
      setSettingsFeedback("", "保存后将清除已存储的自定义密钥");
    });
    const settingsKeyInput = document.getElementById("settings-apikey-input");
    if (settingsKeyInput) settingsKeyInput.addEventListener("input", () => {
      settingsLlmDirty = true;
      if (settingsKeyInput.value.trim()) {
        settingsClearKeyPending = false;
        syncLlmStatusPills();
      }
    });
    const settingsTestBtn = document.getElementById("settings-test-btn");
    if (settingsTestBtn) settingsTestBtn.addEventListener("click", () => { void testLlmSettings(); });
    const settingsSaveBtn = document.getElementById("settings-save-btn");
    if (settingsSaveBtn) settingsSaveBtn.addEventListener("click", () => { void saveLlmSettings(); });
    const settingsTabLlm = document.getElementById("settings-tab-llm");
    if (settingsTabLlm) settingsTabLlm.addEventListener("click", () => { switchSettingsTab("llm"); });
    const settingsTabGw = document.getElementById("settings-tab-gateway");
    if (settingsTabGw) settingsTabGw.addEventListener("click", () => { switchSettingsTab("gateway"); });
    const gwBillingModeSel = document.getElementById("gw-billing-mode");
    if (gwBillingModeSel) gwBillingModeSel.addEventListener("change", () => {
      settingsGwDirty = true;
      const adv = document.getElementById("gw-advanced-webhooks");
      if (adv && gwBillingModeSel.value !== "local-key") adv.open = true;
    });
    for (const gwId of ["gw-profile-select", "gw-max-rows", "gw-max-offset", "gw-max-concurrent", "gw-max-rpm", "gw-max-daily-calls", "gw-max-daily-rows"]) {
      const node = document.getElementById(gwId);
      if (node) {
        node.addEventListener("input", () => { settingsGwDirty = true; updateGwCliPreviewLive(); });
        node.addEventListener("change", () => { settingsGwDirty = true; updateGwCliPreviewLive(); });
      }
    }
    for (const epId of ["gw-billing-endpoint", "gw-metering-endpoint"]) {
      const epNode = document.getElementById(epId);
      if (epNode) epNode.addEventListener("input", () => { settingsGwDirty = true; });
    }
    const gwClearBillBtn = document.getElementById("gw-clear-billing-secret");
    if (gwClearBillBtn) gwClearBillBtn.addEventListener("click", () => {
      settingsGwDirty = true;
      gwClearBillingSecretPending = true;
      const inp = document.getElementById("gw-billing-secret");
      if (inp) {
        inp.value = "";
        inp.placeholder = "保存后将清除已存储验签密钥";
      }
      syncGatewayStatusPills();
      setGatewayFeedback("", "保存后将清除已存储的验签密钥");
    });
    const gwBillInput = document.getElementById("gw-billing-secret");
    if (gwBillInput) gwBillInput.addEventListener("input", () => {
      settingsGwDirty = true;
      if (gwBillInput.value.trim()) {
        gwClearBillingSecretPending = false;
        syncGatewayStatusPills();
      }
    });
    const gwClearMetBtn = document.getElementById("gw-clear-metering-secret");
    if (gwClearMetBtn) gwClearMetBtn.addEventListener("click", () => {
      settingsGwDirty = true;
      gwClearMeteringSecretPending = true;
      const inp = document.getElementById("gw-metering-secret");
      if (inp) {
        inp.value = "";
        inp.placeholder = "保存后将清除已存储推量密钥";
      }
      syncGatewayStatusPills();
      setGatewayFeedback("", "保存后将清除已存储的推量密钥");
    });
    const gwMetInput = document.getElementById("gw-metering-secret");
    if (gwMetInput) gwMetInput.addEventListener("input", () => {
      settingsGwDirty = true;
      if (gwMetInput.value.trim()) {
        gwClearMeteringSecretPending = false;
        syncGatewayStatusPills();
      }
    });
    const gwCopyCliBtn = document.getElementById("gw-copy-cli-btn");
    if (gwCopyCliBtn) gwCopyCliBtn.addEventListener("click", () => {
      const cliPreview = document.getElementById("gw-cli-preview");
      const text = cliPreview ? String(cliPreview.value || "").trim() : "";
      if (!text) return;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        void navigator.clipboard.writeText(text).then(() => {
          showToast("已复制 HTTP MCP 启动命令", "ok");
        }).catch(() => {});
      }
    });
    const gwSaveBtn = document.getElementById("gw-save-btn");
    if (gwSaveBtn) gwSaveBtn.addEventListener("click", () => { void saveGatewaySettings(); });
    const healthHelpBtn = document.getElementById("health-help-btn");
    if (healthHelpBtn) healthHelpBtn.addEventListener("click", () => { openHelpModal(healthHelpBtn); });
    const closeHelpBtn = document.getElementById("close-help-btn");
    if (closeHelpBtn) closeHelpBtn.addEventListener("click", () => { closeHelpModal(); });
    const helpModal = document.getElementById("help-modal");
    if (helpModal) helpModal.addEventListener("click", (ev) => {
      if (ev.target === helpModal) closeHelpModal();
    });

    const previewRawBtn = document.getElementById("preview-mode-raw");
    if (previewRawBtn) previewRawBtn.addEventListener("click", () => {
      tablePreviewMode = "raw";
      renderTablePreviewCard();
    });
    const previewCleanBtn = document.getElementById("preview-mode-clean");
    if (previewCleanBtn) previewCleanBtn.addEventListener("click", () => {
      tablePreviewMode = "clean";
      renderTablePreviewCard();
    });
    const previewSourceBtn = document.getElementById("preview-mode-source");
    if (previewSourceBtn) previewSourceBtn.addEventListener("click", () => {
      tablePreviewMode = "source";
      if (!state || state.hasSession === false) {
        renderTablePreviewCard();
        return;
      }
      if (rawSourceView.loadedKey !== computeSessionKey(state) || !rawSourceView.data) {
        void loadRawSourceRows({ offset: rawSourceView.offset });
      } else {
        renderTablePreviewCard();
      }
    });
    const openRawSourceBtn = document.getElementById("open-raw-source-btn");
    if (openRawSourceBtn) openRawSourceBtn.addEventListener("click", () => {
      void openOriginalSourceFile("open");
    });
    const revealRawSourceBtn = document.getElementById("reveal-raw-source-btn");
    if (revealRawSourceBtn) revealRawSourceBtn.addEventListener("click", () => {
      void openOriginalSourceFile("reveal");
    });
    const dlRawSourceBtn = document.getElementById("download-raw-source-btn");
    if (dlRawSourceBtn) dlRawSourceBtn.addEventListener("click", () => {
      const name = (state && state.sourceFile) || "source_table";
      void downloadAuthedArtifact("/api/session/raw-source", name).catch((err) => {
        showToast((err && err.message) || "下载原表失败", "bad");
      });
    });

    for (const fKey of ["all", "pending", "resolved"]) {
      const fBtn = document.getElementById("filter-btn-" + fKey);
      if (fBtn) fBtn.addEventListener("click", () => {
        caseFilter = fKey;
        const visible = getOrderedVisibleCases();
        if (!visible.length) {
          selectedCaseId = null;
        } else if (!visible.some((c) => c.caseId === selectedCaseId)) {
          selectedCaseId = visible[0].caseId;
          void loadEvidenceFor(selectedCaseId);
        }
        renderQueue();
        renderDetail();
      });
    }

    const reloadBtn = document.getElementById("alert-reload");
    if (reloadBtn) reloadBtn.addEventListener("click", () => { void loadState(); });
    const exportBtn = document.getElementById("export-replay");
    if (exportBtn) exportBtn.addEventListener("click", () => { void exportReplay(); });

    const compileConfirmModal = document.getElementById("compile-confirm-modal");
    if (compileConfirmModal) compileConfirmModal.addEventListener("click", (ev) => {
      if (ev.target === compileConfirmModal) closeCompileConfirmModal();
    });
    const compileCancelBtn = document.getElementById("compile-confirm-cancel");
    if (compileCancelBtn) compileCancelBtn.addEventListener("click", () => { closeCompileConfirmModal(); });
    const compileCloseBtn = document.getElementById("compile-confirm-close");
    if (compileCloseBtn) compileCloseBtn.addEventListener("click", () => { closeCompileConfirmModal(); });
    const compileProceedBtn = document.getElementById("compile-confirm-proceed");
    if (compileProceedBtn) compileProceedBtn.addEventListener("click", () => { void compileGate(true); });

    const activeTableSel = document.getElementById("active-table-select");
    if (activeTableSel) activeTableSel.addEventListener("change", () => {
      void switchActiveTable(activeTableSel.value);
    });
    const activeSheetSel = document.getElementById("active-sheet-select");
    if (activeSheetSel) activeSheetSel.addEventListener("change", () => {
      void switchActiveSheet(activeSheetSel.value);
    });
    const compileBtn = document.getElementById("compile-gate");
    if (compileBtn) compileBtn.addEventListener("click", () => { void compileGate(false, compileBtn); });

    const rulesDrawerBtn = document.getElementById("toggle-rules-drawer");
    if (rulesDrawerBtn) rulesDrawerBtn.addEventListener("click", () => {
      rulesDrawerOpen = !rulesDrawerOpen;
      renderFilterCounts();
      renderRulesDrawer();
    });
    const closeRulesBtn = document.getElementById("close-rules-drawer-btn");
    if (closeRulesBtn) closeRulesBtn.addEventListener("click", () => { closeRulesDrawer(); });
    const rulesDrawerModal = document.getElementById("rules-drawer");
    if (rulesDrawerModal) rulesDrawerModal.addEventListener("click", (ev) => {
      if (ev.target === rulesDrawerModal) closeRulesDrawer();
    });

    const toggleRecheckBtn = document.getElementById("toggle-recheck-modal-btn");
    if (toggleRecheckBtn) toggleRecheckBtn.addEventListener("click", () => {
      if (recheckModalOpen) closeRecheckModal();
      else openRecheckModal(toggleRecheckBtn);
    });
    const closeRecheckBtn = document.getElementById("close-recheck-modal-btn");
    if (closeRecheckBtn) closeRecheckBtn.addEventListener("click", () => { closeRecheckModal(); });
    const recheckModal = document.getElementById("recheck-modal");
    if (recheckModal) recheckModal.addEventListener("click", (ev) => {
      if (ev.target === recheckModal) closeRecheckModal();
    });

    const outboundBtn = document.getElementById("toggle-outbound");
    if (outboundBtn) outboundBtn.addEventListener("click", () => { void toggleOutboundDrawer(); });
    const nerSampleBtn = document.getElementById("ner-sandbox-sample");
    if (nerSampleBtn) nerSampleBtn.addEventListener("click", () => {
      const ta = document.getElementById("ner-sandbox-input");
      if (ta) {
        ta.value = SAMPLE_NER_TEXT;
        ta.focus();
      }
    });
    const nerActiveBtn = document.getElementById("ner-sandbox-active-table");
    if (nerActiveBtn) nerActiveBtn.addEventListener("click", () => { void runNerSandbox(true); });
    const nerRunBtn = document.getElementById("ner-sandbox-run");
    if (nerRunBtn) nerRunBtn.addEventListener("click", () => { void runNerSandbox(false); });

    const batchRecheckBtn = document.getElementById("batch-recheck-btn");
    if (batchRecheckBtn) batchRecheckBtn.addEventListener("click", () => { void runBatchRecheck(); });
    const recheckSel = document.getElementById("recheck-preset-select");
    if (recheckSel) recheckSel.addEventListener("change", () => {
      const tp = document.getElementById("recheck-target-path");
      if (tp && recheckSel.value) tp.value = recheckSel.value;
    });
    const crossPeriodBtn = document.getElementById("cross-period-recheck-btn");
    if (crossPeriodBtn) crossPeriodBtn.addEventListener("click", () => {
      const tp = document.getElementById("recheck-target-path");
      const sel = document.getElementById("recheck-preset-select");
      const targetPath = ((tp && tp.value) || (sel && sel.value) || "").trim();
      void runBatchRecheck(targetPath);
    });

    const tamperBtn = document.getElementById("tamper-drill-btn");
    if (tamperBtn) tamperBtn.addEventListener("click", () => { void runTamperDrill(); });

    const copyMcpBtn = document.getElementById("copy-mcp");
    if (copyMcpBtn) copyMcpBtn.addEventListener("click", () => { void copyMcpSnippet("ready"); });
    const mcpFormatSelect = document.getElementById("mcp-format-select");
    if (mcpFormatSelect) mcpFormatSelect.addEventListener("change", () => {
      mcpPreviewCache.selectedFormatId = mcpFormatSelect.value || "cherry-studio";
      renderMcpPreview();
    });
    const copySanitizedBtn = document.getElementById("copy-mcp-sanitized");
    if (copySanitizedBtn) copySanitizedBtn.addEventListener("click", () => { void copyMcpSnippet("sanitized"); });
    const verifyBtn = document.getElementById("run-verify");
    if (verifyBtn) verifyBtn.addEventListener("click", () => { void runVerify(true); });

    const probeForm = document.getElementById("probe-form");
    if (probeForm) probeForm.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const input = document.getElementById("probe-sql");
      void runProbeQuery(input ? input.value : "");
    });
    const gotoMcp = document.getElementById("delivery-goto-mcp");
    if (gotoMcp) gotoMcp.addEventListener("click", () => {
      switchDeliveryPane("export");
      const details = document.getElementById("mcp-preview-details");
      if (details) details.open = true;
      const btn = document.getElementById("copy-mcp");
      if (btn && typeof btn.focus === "function") btn.focus();
    });
    const gotoExport = document.getElementById("delivery-goto-export");
    if (gotoExport) gotoExport.addEventListener("click", () => {
      switchDeliveryPane("export");
      const btn = document.getElementById("export-delivery-bundle");
      if (btn && typeof btn.focus === "function") btn.focus();
    });

    const exportMap = [
      ["export-delivery-xlsx", "xlsx"],
      ["export-delivery-csv", "csv"],
      ["export-delivery-bundle", "all"]
    ];
    for (const [btnId, fmt] of exportMap) {
      const b = document.getElementById(btnId);
      if (b) b.addEventListener("click", () => { void exportDelivery(fmt); });
    }

    switchTab("overview");
    await loadState();
    connectSse();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => { void boot(); });
  } else {
    void boot();
  }
})();`;

/**
 * Render the zero-dependency, single-page Local Studio HTML UI.
 * Uses only inline styles/scripts, injects the per-session token safely for `X-Studio-Token`,
 * defaults to warm archival Light mode with Dark/Large-font toggles,
 * and a 3-step governance workflow workbench (`1 体检与数据` → `2 裁决与编译` → `3 查询与交付`).
 */
export function renderStudioHtml(options: StudioTemplateOptions = {}): string {
  const title = escapeHtml(options.title?.trim() || "DataClinic 数诊 · Local Studio");
  const configJson = serializeEmbeddedJson({ sessionToken: options.sessionToken ?? "" });
  return `<!doctype html>
<html lang="zh-CN" data-theme="light" data-presenter="off">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'self';">
<link rel="icon" type="image/png" href="${STUDIO_LOGO_DATA_URI}">
<title>${title}</title>
<style>${STUDIO_STYLES}</style>
</head>
<body>
<div class="app">
  <header class="topbar">
    <button type="button" class="brand brand-btn" id="brand-home-btn" data-home-nav="off" aria-label="返回主页"><img class="brand-mark" src="${STUDIO_LOGO_DATA_URI}" width="24" height="24" alt="" aria-hidden="true">DataClinic<span>数诊</span></button>
    <button type="button" class="btn sm hidden" id="back-home-btn" aria-label="返回主页选表">← 主页</button>
    <div class="source-info" id="source-info">
      <span class="source-name" id="source-file">—</span>
      <select class="compact-select hidden" id="active-table-select" aria-label="切换当前数据表"></select>
      <code class="mono-tag hidden" id="source-hash">—</code>
      <span class="pill accent hidden" id="top-refs-pill"></span>
      <select class="compact-select hidden" id="active-sheet-select" aria-label="切换工作表"></select>
    </div>
    <nav class="tab-nav" id="main-tab-nav" role="tablist" aria-label="处理流程">
      <button type="button" class="tab-btn" id="tab-btn-overview" role="tab" aria-selected="true" aria-controls="tab-panel-overview" data-tab="overview">1 体检与数据</button>
      <button type="button" class="tab-btn" id="tab-btn-review" role="tab" aria-selected="false" aria-controls="tab-panel-review" data-tab="review">2 裁决与编译<span class="tab-count" id="tab-pending-count">0</span></button>
      <button type="button" class="tab-btn" id="tab-btn-delivery" role="tab" aria-selected="false" aria-controls="tab-panel-delivery" data-tab="delivery">3 查询与交付</button>
    </nav>
    <div class="topbar-right">
      <span class="pill neutral hidden" id="top-health">健康度 —</span>
      <span class="pill neutral"><i class="sse-dot" id="sse-dot"></i><span id="sse-label">连接中</span></span>
      <button type="button" class="btn sm progress-summary hidden" id="gp-summary-btn" aria-label="查看最近任务进度和日志">任务完成</button>
      <button type="button" class="btn" id="settings-drawer-btn" aria-label="外部模型与系统设置" title="外部模型与系统设置">设置</button>
      <details class="topbar-menu">
        <summary class="btn">显示</summary>
        <div class="topbar-menu-items">
          <button type="button" class="btn" id="presenter-toggle" aria-pressed="false" aria-label="切换大字号显示" title="切换大字号显示">大字</button>
          <button type="button" class="btn" id="theme-toggle" aria-label="切换主题">暗色</button>
          <button type="button" class="btn" id="help-drawer-btn" aria-label="边界与合规说明" title="边界与合规说明">说明</button>
        </div>
      </details>
    </div>
  </header>

  <div class="banner" id="alert-banner" role="alert">
    <span id="alert-text"></span>
    <button type="button" class="btn" id="alert-reload">刷新状态</button>
  </div>

  <section class="global-progress hidden" id="global-progress-bar" aria-live="polite" tabindex="-1">
    <div class="gp-scan-panel">
    <div class="gp-heading"><span class="gp-spinner" aria-hidden="true"></span><div><strong id="gp-heading-title">正在进行数据体检</strong><p id="gp-heading-desc">逐步诊断并生成结果，可随时取消</p></div></div>
    <div class="gp-main-row">
      <div class="gp-info">
        <span class="gp-dot" id="gp-dot"></span>
        <span class="pill accent" id="gp-stage">准备中</span>
        <span class="gp-detail" id="gp-detail"></span>
      </div>
      <div class="gp-track-wrap" role="progressbar" id="gp-track-wrap" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
        <div class="gp-track"><div class="gp-fill" id="gp-fill"></div></div>
        <span class="gp-pct tabular" id="gp-pct">0%</span>
        <span class="gp-elapsed tabular" id="gp-elapsed">00:00</span>
      </div>
      <div class="gp-actions">
        <button type="button" class="btn gp-cancel" id="gp-cancel-btn">取消体检</button>
        <button type="button" class="btn sm hidden" id="gp-debug-btn" title="复制任务诊断与最近日志">调试详情</button>
        <button type="button" class="btn sm" id="gp-toggle-logs-btn" aria-expanded="false">日志 (0)</button>
        <button type="button" class="btn sm hidden" id="gp-close-btn" aria-label="收起进度条">收起</button>
      </div>
    </div>
    <div class="gp-log-heading"><span id="gp-log-heading-label">实时日志</span><span id="gp-log-heading-hint">最新进展将持续显示在下方</span></div>
    <div class="gp-logs hidden" id="gp-logs" role="log" aria-label="任务实时日志"></div>
    </div>
  </section>

  <section class="launcher-shell hidden" id="launcher-shell" aria-label="打开或切换表格"></section>

  <div class="scan-privacy-notice hidden" id="scan-privacy-notice" aria-live="polite"></div>

  <div id="studio-tabs-root">
    <section class="tab-panel" id="tab-panel-overview" role="tabpanel" aria-labelledby="tab-btn-overview" data-tab-panel="overview">
      <div class="workflow-strip" id="workflow-strip-overview">
        <h1 class="card-title">体检概览</h1>
        <div class="workflow-strip-actions">
          <span class="muted" id="overview-gate-status">闸门待编译</span>
          <button type="button" class="btn primary sm" id="overview-next-review-btn">前往裁决与编译 →</button>
        </div>
      </div>

      <div class="subpane-stage">
        <div class="subpane" id="overview-pane-summary">
          <div class="overview-hero-grid">
            <article class="panel card-pad" id="health-card">
              <div class="card-head">
                <div class="card-title-group">
                  <h2 class="card-title">数据健康度指数</h2>
                  <button type="button" class="help-icon-btn" id="health-help-btn" aria-label="指标说明" title="边界与合规说明">?</button>
                </div>
                <span class="pill neutral" id="health-grade-pill">待体检</span>
              </div>
              <div class="health-body">
                <div class="health-gauge-box">
                  <div id="health-gauge-wrap"></div>
                  <div class="health-after-meta" id="health-after-meta"></div>
                </div>
                <div class="health-dims" id="health-dims"></div>
              </div>
            </article>

            <article class="panel card-pad" id="conservation-card">
              <div class="card-head">
                <h2 class="card-title">行守恒与敏感列剥离</h2>
                <span class="pill neutral" id="conservation-status">—</span>
              </div>
              <div class="eq" id="conservation-eq"></div>
              <div class="bar" id="conservation-bar"></div>
              <div class="legend" id="conservation-legend"></div>
              <details class="hairline-block sensitive-fold" id="excluded-cols-details">
                <summary><span>物理剥离敏感列</span><span class="tabular" id="excluded-cols-count">0 列</span></summary>
                <div class="chip-list" id="excluded-cols-list"></div>
              </details>
            </article>
          </div>

          <section id="overview-pane-preview" aria-label="数据预览">
            <article class="panel card-pad panel-fill hidden" id="table-preview-card">
              <div class="card-head">
                <h2 class="card-title">数据预览</h2>
                <div class="card-actions">
                  <div class="segmented" role="tablist" aria-label="表格视图切换">
                    <button type="button" class="seg-btn" id="preview-mode-raw" role="tab" aria-selected="true">脱敏原表</button>
                    <button type="button" class="seg-btn" id="preview-mode-clean" role="tab" aria-selected="false">洁净视图</button>
                    <button type="button" class="seg-btn" id="preview-mode-source" role="tab" aria-selected="false">原始数据（未脱敏）</button>
                  </div>
                  <details class="file-tools hidden" id="raw-source-actions">
                    <summary class="btn sm">原文件</summary>
                    <div class="file-tools-actions">
                      <button type="button" class="btn sm" id="open-raw-source-btn" title="调用系统默认软件打开原始文件">打开</button>
                      <button type="button" class="btn sm" id="reveal-raw-source-btn" title="在系统文件管理器中定位原始文件">定位</button>
                      <button type="button" class="btn sm" id="download-raw-source-btn" title="保存原始文件副本">下载</button>
                    </div>
                  </details>
                </div>
              </div>
              <div class="preview-meta-row" id="table-preview-meta"></div>
              <div id="table-preview-body"></div>
            </article>
          </section>

          <details class="tool-fold" id="overview-pane-matrix">
            <summary class="tool-fold-summary" id="overview-subtab-matrix">
              <span class="tool-fold-title">列质量矩阵</span>
              <span class="muted tabular" id="column-matrix-count">0 列</span>
            </summary>
            <div class="tool-fold-body" id="column-matrix-card">
              <div id="column-quality-matrix"></div>
            </div>
          </details>

          <details class="tool-fold" id="overview-pane-privacy">
            <summary class="tool-fold-summary" id="overview-subtab-privacy">
              <span class="tool-fold-title">隐私审计</span>
            </summary>
            <div class="tool-fold-body overview-detail-body">
              <article class="panel card-pad" id="outbound-card">
                <div class="card-head">
                  <h2 class="card-title">出域隐私审计</h2>
                  <div class="card-actions">
                    <span class="pill ok" id="outbound-mode-pill">纯离线 · 0 外联</span>
                    <button type="button" class="btn" id="toggle-outbound">查看出域 JSON</button>
                  </div>
                </div>
                <div class="drawer" id="outbound-drawer"></div>
              </article>

              <details class="tool-fold" id="ner-tool-fold">
                <summary class="tool-fold-summary">
                  <span class="tool-fold-title">自由文本脱敏抽检（本地 NER / 规则）</span>
                  <span class="pill neutral" id="ner-status-pill">正则规则回退</span>
                </summary>
                <div class="tool-fold-body" id="ner-sandbox-card">
                  <div class="tool-fold-actions">
                    <button type="button" class="btn sm" id="ner-sandbox-active-table">抽检当前表自由文本</button>
                    <button type="button" class="btn sm" id="ner-sandbox-sample">填入测试文本</button>
                  </div>
                  <textarea class="input" id="ner-sandbox-input" rows="3" aria-label="输入待扫描中文文本" placeholder="点击「抽检当前表自由文本」或输入自由文本，检验纯本地四层脱敏"></textarea>
                  <div class="ner-controls">
                    <button type="button" class="btn primary" id="ner-sandbox-run">执行脱敏扫描</button>
                    <span class="muted tabular" id="ner-sandbox-meta"></span>
                  </div>
                  <div class="ner-result" id="ner-sandbox-result"></div>
                </div>
              </details>
            </div>
          </details>
        </div>
      </div>
    </section>

    <section class="tab-panel hidden" id="tab-panel-review" role="tabpanel" aria-labelledby="tab-btn-review" data-tab-panel="review">
      <div class="review-toolbar">
        <div class="segmented" role="tablist" aria-label="案卷状态筛选">
          <button type="button" class="seg-btn" id="filter-btn-all" role="tab" aria-selected="true" data-case-filter="all">全部</button>
          <button type="button" class="seg-btn" id="filter-btn-pending" role="tab" aria-selected="false" data-case-filter="pending">待裁决</button>
          <button type="button" class="seg-btn" id="filter-btn-resolved" role="tab" aria-selected="false" data-case-filter="resolved">已处理</button>
        </div>
        <div class="kbd-hints">
          <span><span class="kbd">J</span>/<span class="kbd">K</span> 切换</span>
          <span><span class="kbd">A</span> 批准</span>
          <span><span class="kbd">Q</span> 隔离</span>
          <span><span class="kbd">U</span> 撤销</span>
          <span><span class="kbd">R</span> 驳回</span>
        </div>
        <div class="card-actions">
          <button type="button" class="btn" id="toggle-rules-drawer">规则库 (0)</button>
          <button type="button" class="btn" id="toggle-recheck-modal-btn">跨期复诊</button>
          <button type="button" class="btn primary" id="compile-gate">重新编译闸门</button>
        </div>
      </div>

      <main class="workspace" id="workspace-main">
        <aside class="panel queue-panel" id="case-queue" aria-label="案卷队列"></aside>
        <section class="panel detail-panel" id="detail-panel" aria-label="当前案卷证据与裁决"></section>
      </main>
    </section>

    <section class="tab-panel hidden" id="tab-panel-delivery" role="tabpanel" aria-labelledby="tab-btn-delivery" data-tab-panel="delivery">
      <div class="workflow-strip" id="workflow-strip-delivery">
        <div class="segmented" id="delivery-subnav" role="tablist" aria-label="查询与交付二级视图">
          <button type="button" class="seg-btn" id="delivery-subtab-sql" role="tab" aria-selected="true" aria-controls="delivery-pane-sql" data-delivery-pane="sql">SQL 查询台</button>
          <button type="button" class="seg-btn" id="delivery-subtab-verify" role="tab" aria-selected="false" aria-controls="delivery-pane-verify" data-delivery-pane="verify">独立验真与校验</button>
          <button type="button" class="seg-btn" id="delivery-subtab-export" role="tab" aria-selected="false" aria-controls="delivery-pane-export" data-delivery-pane="export">交付输出</button>
        </div>
        <div class="workflow-strip-actions">
          <span class="pill neutral" id="delivery-gate-pill">闸门待编译</span>
        </div>
      </div>

      <div class="subpane-stage">
        <div class="subpane is-sparse" id="delivery-pane-sql" role="tabpanel" aria-labelledby="delivery-subtab-sql">
          <div class="delivery-verdict" id="delivery-verdict" aria-live="polite">
            <div class="delivery-verdict-main">
              <div class="eq"><span>原表 —</span><span class="op">=</span><span class="ok">洁净 —</span><span class="op">+</span><span class="warn">隔离 —</span><span class="op">+</span><span class="info">去重 —</span></div>
            </div>
            <span class="pill neutral" id="delivery-ready-pill">还不能交付</span>
          </div>
          <div class="delivery-workbench">
            <article class="panel card-pad panel-fill" id="fuse-arena-card">
              <div class="card-head">
                <h2 class="card-title" id="delivery-preview-title">洁净交付表</h2>
                <span class="mono-tag" id="delivery-preview-meta">等待会话</span>
              </div>
              <div class="delivery-preview-stage" id="delivery-preview-stage">
                <div class="empty">打开数据表后，这里显示洁净抽样。</div>
              </div>
              <details class="tool-fold" id="delivery-sql-fold">
                <summary class="tool-fold-summary">
                  <span class="tool-fold-title">自定义 SQL</span>
                  <span class="muted">只读 · clean_verified_view · 上限 50 行</span>
                </summary>
                <div class="tool-fold-body">
                  <form class="probe-form" id="probe-form">
                    <input type="text" class="probe-input" id="probe-sql" placeholder="SELECT * FROM clean_verified_view LIMIT 5" aria-label="只读 SQL 查询">
                    <button type="submit" class="btn primary">执行查询</button>
                  </form>
                </div>
              </details>
              <div class="probe-result" id="probe-result"></div>
            </article>
            <aside class="delivery-side" aria-label="交付门槛与出口">
              <section class="track-card" id="delivery-readiness-card">
                <div class="track-head">
                  <h3 class="track-title">交付门槛</h3>
                </div>
                <div class="checklist-grid" id="delivery-readiness-list"></div>
              </section>
              <section class="track-card" id="delivery-exits-card">
                <div class="track-head">
                  <h3 class="track-title">两条出路</h3>
                </div>
                <button type="button" class="jump-card" id="delivery-goto-mcp">
                  <span class="jump-card-text">
                    <span class="jump-card-title">复制 MCP 配置</span>
                    <span class="jump-card-meta">只读 · 50 行</span>
                  </span>
                  <span class="jump-card-arrow">→</span>
                </button>
                <button type="button" class="jump-card" id="delivery-goto-export">
                  <span class="jump-card-text">
                    <span class="jump-card-title">导出净表或回放</span>
                    <span class="jump-card-meta">XLSX · CSV · replay</span>
                  </span>
                  <span class="jump-card-arrow">→</span>
                </button>
              </section>
              <section class="track-card" id="delivery-probes-card">
                <div class="track-head">
                  <h3 class="track-title">红绿盾试探</h3>
                </div>
                <div class="probe-presets" id="probe-presets"></div>
              </section>
            </aside>
          </div>
        </div>

        <div class="subpane subpane-scroll hidden" id="delivery-pane-verify" role="tabpanel" aria-labelledby="delivery-subtab-verify">
          <article class="panel card-pad" id="verify-mcp-card">
            <div class="card-head">
              <h2 class="card-title">独立验真与审计哈希链</h2>
              <div class="card-actions">
                <button type="button" class="btn primary" id="run-verify">一键验真</button>
              </div>
            </div>
            <div id="verify-checks"><div class="empty">进入后自动验真</div></div>
            <div class="hairline-block">
              <div class="sub-label"><span>审计哈希链节点</span></div>
              <div class="chain-strip" id="chain-strip"></div>
            </div>
          </article>

          <details class="tool-fold" id="tamper-tool-fold">
            <summary class="tool-fold-summary">
              <span class="tool-fold-title">副本篡改验真</span>
              <span class="muted">隔离副本注入改写后验算哈希链</span>
            </summary>
            <div class="tool-fold-body" id="tamper-drill-card">
              <div class="tool-fold-actions">
                <button type="button" class="btn warn" id="tamper-drill-btn">运行篡改检测</button>
              </div>
              <div id="tamper-drill-result">
                <div class="empty">待运行</div>
              </div>
            </div>
          </details>
        </div>

        <div class="subpane hidden" id="delivery-pane-export" role="tabpanel" aria-labelledby="delivery-subtab-export">
          <article class="panel card-pad panel-fill" id="delivery-export-card">
            <div class="card-head">
              <h2 class="card-title">交付输出</h2>
            </div>
            <div class="dual-track-grid">
              <section class="track-card" id="track-mcp-card" aria-label="AI 只读 MCP 配置">
                <div class="track-head">
                  <h3 class="track-title">AI 只读 MCP</h3>
                  <span class="pill accent">只读 · 50 行 · 敏感列剥离</span>
                </div>
                <div class="muted">MCP 由 AI 客户端独立拉起和关闭；退出工作台前请先断开客户端连接。</div>
                <div class="mcp-format-picker">
                  <label for="mcp-format-select">目标客户端格式</label>
                  <select class="compact-select" id="mcp-format-select">
                    <option value="cherry-studio">Cherry Studio</option>
                    <option value="claude-cursor-windsurf">Claude / Cursor / Windsurf</option>
                    <option value="codex">Codex · TOML</option>
                    <option value="vscode">VS Code · servers</option>
                  </select>
                </div>
                <div class="mcp-format-hint" id="mcp-format-hint" aria-live="polite">
                  选择目标 AI 客户端后，预览和复制按钮会切换为对应配置格式。
                </div>
                <div class="export-actions">
                  <button type="button" class="btn primary" id="copy-mcp">复制当前格式配置</button>
                  <button type="button" class="btn" id="copy-mcp-sanitized">复制脱敏模板</button>
                </div>
                <details class="stage2-details" id="mcp-preview-details">
                  <summary class="stage2-summary">配置预览</summary>
                  <pre class="code-pre" id="mcp-preview-code">等待读取可执行 MCP 配置…</pre>
                </details>
              </section>

              <section class="track-card" id="track-static-card" aria-label="静态文件与离线回放导出">
                <div class="track-head">
                  <h3 class="track-title">静态文件导出</h3>
                  <span class="pill neutral">脱敏净表 · 离线回放</span>
                </div>
                <div class="checklist-grid" id="static-purification-checklist"></div>
                <div class="export-actions">
                  <button type="button" class="btn primary" id="export-delivery-bundle">完整交付包</button>
                  <button type="button" class="btn" id="export-delivery-xlsx">XLSX</button>
                  <button type="button" class="btn" id="export-delivery-csv">CSV</button>
                  <button type="button" class="btn" id="export-replay">导出离线校验 Replay</button>
                </div>
                <div id="delivery-export-list"></div>
              </section>
            </div>
          </article>
        </div>
      </div>
    </section>
  </div>
</div>

<div class="modal-backdrop" id="help-modal" role="dialog" aria-modal="true" aria-labelledby="help-modal-title">
  <div class="modal-dialog compact">
    <div class="modal-head">
      <h2 class="card-title" id="help-modal-title">边界与合规说明</h2>
      <button type="button" class="btn sm" id="close-help-btn" aria-label="关闭">关闭</button>
    </div>
    <p class="compliance-note" id="health-compliance-notice"></p>
    <div class="help-sections">
      <div class="help-item">
        <strong>1. 健康度指数口径边界</strong>
        <p>由本地确定性探针加权计算（data_health_index），用于体检辅助研判，不替代持牌机构官方测评结论。</p>
      </div>
      <div class="help-item">
        <strong>2. 三档隐私运行模式</strong>
        <p>offline 物理禁止外网；redacted 仅允许去标识列画像经过 Fail-Closed 出域闸门；local-llm 仅对接本机离线推理端点。</p>
      </div>
      <div class="help-item">
        <strong>3. 流式哈希链与独立验真</strong>
        <p>verified_gate.duckdb 逐行流式计算三表 SHA-256 锚点，独立验真器与 replay.html 均可断网重算校验。</p>
      </div>
      <div class="help-item">
        <strong>4. 动态 MCP 闸门 vs 静态交付</strong>
        <p>MCP 动态闸门在查询期拦截写操作、敏感列与混指标聚合；静态导出文件仅含脱敏净表与离线回放凭单。</p>
      </div>
    </div>
  </div>
</div>

<div class="modal-backdrop" id="settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-modal-title">
  <div class="modal-dialog compact">
    <div class="modal-head">
      <h2 class="card-title" id="settings-modal-title">系统与接口设置</h2>
      <button type="button" class="btn sm" id="close-settings-btn" aria-label="关闭">关闭</button>
    </div>
    <div class="settings-tabs" role="tablist" aria-label="设置分组">
      <button type="button" class="settings-tab-btn" id="settings-tab-llm" role="tab" aria-selected="true" aria-controls="settings-pane-llm">模型与模式</button>
      <button type="button" class="settings-tab-btn" id="settings-tab-gateway" role="tab" aria-selected="false" aria-controls="settings-pane-gateway">对外供数与限流</button>
    </div>
    <div class="settings-grid" id="settings-pane-llm" role="tabpanel" aria-labelledby="settings-tab-llm">
      <div class="settings-status-row" id="settings-status-row"></div>
      <label class="opt-field">
        <span class="opt-label">服务商预设</span>
        <select class="compact-select" id="settings-preset-select">
          <option value="">自定义接入…</option>
        </select>
      </label>
      <div class="settings-row-2">
        <label class="opt-field">
          <span class="opt-label">规则提炼默认模式</span>
          <select class="compact-select" id="settings-mode-select">
            <option value="offline">纯离线模板</option>
            <option value="redacted">境内脱敏模型</option>
            <option value="local-llm">本地/内网模型</option>
          </select>
        </label>
        <label class="opt-field">
          <span class="opt-label">扫描默认策略</span>
          <select class="compact-select" id="settings-scan-mode-select">
            <option value="offline">纯离线体检</option>
            <option value="redacted">脱敏单 Agent</option>
            <option value="local-llm">本地/内网大模型</option>
          </select>
        </label>
      </div>
      <label class="opt-field">
        <span class="opt-label">OpenAI 兼容接口地址</span>
        <div class="path-row">
          <input type="url" class="path-input" id="settings-endpoint-input" placeholder="OpenAI 兼容 /v1 接口地址（本地回环或 HTTPS）" autocomplete="off">
          <button type="button" class="btn sm" id="settings-reset-endpoint-btn">清空地址</button>
        </div>
      </label>
      <label class="settings-check">
        <input type="checkbox" id="settings-allow-custom-endpoint">
        <span>允许自定义公网 HTTPS 网关（放行白名单外 OpenAI 兼容接口，仍强制 4 层脱敏出域并审计留档）</span>
      </label>
      <label class="opt-field">
        <span class="opt-label">模型名称 (Model ID)</span>
        <div class="path-row">
          <input type="text" class="path-input" id="settings-model-input" list="settings-model-presets" placeholder="deepseek-flash / qwen-plus / qwen2.5:14b" autocomplete="off">
          <button type="button" class="btn sm" id="settings-fetch-models-btn">获取模型</button>
        </div>
        <datalist id="settings-model-presets">
          <option value="deepseek-flash" label="DeepSeek-V4.1-Flash-1017 (官方 API)"></option>
          <option value="deepseek-ai/DeepSeek-V4.1-Flash-1017" label="DeepSeek-V4.1-Flash-1017 (开源权重 / vLLM)"></option>
          <option value="deepseek-chat" label="DeepSeek Chat"></option>
          <option value="deepseek-reasoner" label="DeepSeek Reasoner"></option>
          <option value="qwen-plus" label="阿里云百炼 Qwen Plus"></option>
          <option value="qwen2.5:14b" label="Ollama 本地 Qwen2.5 14B"></option>
        </datalist>
      </label>
      <div class="settings-discovered-models hidden" id="settings-discovered-models-wrap">
        <div class="settings-discovered-head">
          <span>可用模型</span>
          <span class="mono" id="settings-discovered-models-count">0</span>
        </div>
        <select class="compact-select" id="settings-discovered-models-select" aria-label="从接口获取的模型列表">
          <option value="">选择发现的模型…</option>
        </select>
        <div class="chip-list settings-model-chips" id="settings-discovered-models-chips"></div>
      </div>
      <label class="opt-field">
        <span class="opt-label">API Key</span>
        <div class="path-row">
          <input type="password" class="path-input" id="settings-apikey-input" placeholder="输入 API Key，留空保持当前配置" autocomplete="off">
          <button type="button" class="btn sm" id="settings-toggle-apikey-btn">显示</button>
          <button type="button" class="btn sm" id="settings-clear-apikey-btn">清除密钥</button>
        </div>
      </label>
      <div class="settings-feedback hidden" id="settings-feedback" role="status" aria-live="polite"></div>
      <div class="modal-foot">
        <button type="button" class="btn" id="settings-test-btn">测试连通性</button>
        <button type="button" class="btn primary" id="settings-save-btn">保存设置</button>
      </div>
    </div>
    <div class="settings-grid hidden" id="settings-pane-gateway" role="tabpanel" aria-labelledby="settings-tab-gateway">
      <div class="settings-status-row" id="gw-status-row"></div>
      <div class="settings-row-2">
        <label class="opt-field">
          <span class="opt-label">对外 MCP 工具档位</span>
          <select class="compact-select" id="gw-profile-select">
            <option value="commerce">对外供数 2+1（先验货再买数）</option>
            <option value="local">本机完整（含明细诊断工具）</option>
          </select>
        </label>
        <label class="opt-field">
          <span class="opt-label">鉴权与计费模式</span>
          <select class="compact-select" id="gw-billing-mode">
            <option value="local-key">本机 Key + 配额</option>
            <option value="custom-http-402">HTTP 402 支付校验（预留）</option>
            <option value="gateway-passthrough">预留云市场网关透传</option>
          </select>
        </label>
      </div>
      <div class="settings-row-2">
        <label class="opt-field">
          <span class="opt-label">单次最大返回行 (MAX_ROWS)</span>
          <input type="number" class="path-input" id="gw-max-rows" min="1" max="50" value="50">
        </label>
        <label class="opt-field">
          <span class="opt-label">最大分页深度 (maxOffset)</span>
          <input type="number" class="path-input" id="gw-max-offset" min="0" max="10000" value="100">
        </label>
      </div>
      <div class="settings-row-2">
        <label class="opt-field">
          <span class="opt-label">单 Key 并发上限</span>
          <input type="number" class="path-input" id="gw-max-concurrent" min="1" max="32" value="2">
        </label>
        <label class="opt-field">
          <span class="opt-label">单 Key 每分钟频控 (RPM)</span>
          <input type="number" class="path-input" id="gw-max-rpm" min="1" max="600" value="60">
        </label>
      </div>
      <div class="settings-row-2">
        <label class="opt-field">
          <span class="opt-label">单日收费调用上限</span>
          <input type="number" class="path-input" id="gw-max-daily-calls" min="1" max="100000" value="200">
        </label>
        <label class="opt-field">
          <span class="opt-label">单日累计返回行封顶</span>
          <input type="number" class="path-input" id="gw-max-daily-rows" min="1" max="1000000" value="500">
        </label>
      </div>
      <details class="gw-advanced-details" id="gw-advanced-webhooks">
        <summary>回调与计量推量（仅外接计费网关时需填写）</summary>
        <div class="gw-advanced-body">
          <label class="opt-field">
            <span class="opt-label">预留支付/验签回调地址</span>
            <input type="url" class="path-input" id="gw-billing-endpoint" placeholder="本地回环或 HTTPS 验签接口（可选）" autocomplete="off">
          </label>
          <label class="opt-field">
            <span class="opt-label">预留验签密钥</span>
            <div class="path-row">
              <input type="password" class="path-input" id="gw-billing-secret" placeholder="留空表示不修改" autocomplete="off">
              <button type="button" class="btn sm" id="gw-clear-billing-secret">清除</button>
            </div>
          </label>
          <label class="opt-field">
            <span class="opt-label">预留计量推量地址</span>
            <input type="url" class="path-input" id="gw-metering-endpoint" placeholder="本地回环或 HTTPS 计量接收接口（可选）" autocomplete="off">
          </label>
          <label class="opt-field">
            <span class="opt-label">预留推量密钥</span>
            <div class="path-row">
              <input type="password" class="path-input" id="gw-metering-secret" placeholder="留空表示不修改" autocomplete="off">
              <button type="button" class="btn sm" id="gw-clear-metering-secret">清除</button>
            </div>
          </label>
        </div>
      </details>
      <label class="opt-field">
        <span class="opt-label">对应 HTTP MCP 启动参数预览</span>
        <div class="path-row">
          <textarea class="path-input settings-mono-preview" id="gw-cli-preview" rows="2" readonly>dataclinic mcp-http --registry &lt;GATES_REGISTRY.json&gt; --keys &lt;CALLER_KEYS.json&gt; --profile commerce --max-rows 50 --max-offset 100 --max-concurrent 2 --max-rpm 60 --max-daily-calls 200 --max-daily-rows 500</textarea>
          <button type="button" class="btn sm" id="gw-copy-cli-btn">复制</button>
        </div>
      </label>
      <div class="settings-feedback hidden" id="gw-feedback" role="status" aria-live="polite"></div>
      <div class="modal-foot">
        <button type="button" class="btn primary" id="gw-save-btn">保存供数配置</button>
      </div>
    </div>
  </div>
</div>

<div class="modal-backdrop modal-backdrop-hidden hidden" id="rules-drawer" role="dialog" aria-modal="true" aria-labelledby="rules-modal-title">
  <div class="modal-dialog modal-wide">
    <div class="modal-head">
      <div>
        <h2 class="card-title" id="rules-modal-title">规则库与生命周期</h2>
        <span class="muted">draft → backtested → canary → enforced / archived</span>
      </div>
      <button type="button" class="btn sm" id="close-rules-drawer-btn" aria-label="关闭">关闭</button>
    </div>
    <div class="rules-list" id="rules-drawer-list"></div>
  </div>
</div>

<div class="modal-backdrop" id="recheck-modal" role="dialog" aria-modal="true" aria-labelledby="recheck-modal-title">
  <div class="modal-dialog modal-wide" id="batch-recheck-card">
    <div class="modal-head">
      <h2 class="card-title" id="recheck-modal-title">规则跨期离线复诊与多工作表复检</h2>
      <div class="card-actions">
        <button type="button" class="btn sm" id="batch-recheck-btn">批量复检工作表</button>
        <button type="button" class="btn sm" id="close-recheck-modal-btn" aria-label="关闭">关闭</button>
      </div>
    </div>
    <div class="cross-period-row">
      <select class="compact-select" id="recheck-preset-select" aria-label="选择下期样例表">
        <option value="">加载样例中…</option>
      </select>
      <input type="text" class="path-input" id="recheck-target-path" placeholder="选择或输入下期 CSV/XLSX 路径（如 examples/sample-data/clinic_minimal_next_month.csv）" aria-label="下期数据路径">
      <button type="button" class="btn primary" id="cross-period-recheck-btn">规则跨期离线复诊</button>
    </div>
    <div id="batch-recheck-result"></div>
  </div>
</div>

<div class="modal-backdrop" id="compile-confirm-modal" role="dialog" aria-modal="true" aria-labelledby="compile-confirm-title">
  <div class="modal-dialog compact">
    <div class="modal-head">
      <h2 class="card-title" id="compile-confirm-title">存在未裁决高危案卷</h2>
      <button type="button" class="btn sm" id="compile-confirm-close" aria-label="关闭">关闭</button>
    </div>
    <p class="modal-copy" id="compile-confirm-summary"></p>
    <div class="chip-list" id="compile-confirm-ids"></div>
    <div class="modal-foot">
      <button type="button" class="btn" id="compile-confirm-cancel">返回继续裁决</button>
      <button type="button" class="btn warn" id="compile-confirm-proceed">确认含待裁决继续编译</button>
    </div>
  </div>
</div>

<div class="toast" id="toast" role="status" aria-live="polite"></div>
<script id="dataclinic-studio-config" type="application/json">${configJson}</script>
<script id="dataclinic-studio-app">${STUDIO_APP_SCRIPT}</script>
</body>
</html>
`;
}
